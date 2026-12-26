// Interaction latency of the built client: how long each action takes to show on screen, measured in the page from
// the input event's timestamp to the first animation frame after the expected content is visible. A real host with
// the fake agent is seeded with 40 sessions (one of them long and rich in markdown), then a desktop and a
// CPU-throttled iPhone profile work through the journeys.
//
//   node scripts/bench-interaction.ts [--runs 3] [--dist <folder>] [--host <checkout>] [--json <file>] [--only <journey>]
//
// Animations stay enabled. Long tasks (>50 ms) and long animation frames are collected from the page's own timeline.

import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";

import { chromium, devices, type Browser, type BrowserContext, type CDPSession, type Locator, type Page } from "playwright";

import {
  answered,
  createCleanup,
  listen,
  measureShown,
  owner,
  prose,
  session,
  shown,
  sleep,
  startHost,
  staticServer,
  type Call,
} from "./lib/bench-rig.ts";

const root = resolve(import.meta.dirname, "..");
const { values: args } = parseArgs({
  options: {
    runs: { type: "string", default: "3" },
    dist: { type: "string", default: join(root, "dist") },
    host: { type: "string", default: root },
    json: { type: "string" },
    only: { type: "string" },
  },
});
const RUNS = Number(args.runs);
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error("--runs must be a positive integer");
const ONLY = args.only?.toLowerCase();

const PROFILES = [
  { name: "desktop", touch: false, cpu: 1, viewport: { width: 1440, height: 900 }, device: null },
  { name: "phone", touch: true, cpu: 4, viewport: { width: 393, height: 852 }, device: "iPhone 15" },
] as const;
type Profile = (typeof PROFILES)[number];

const JOURNEYS = [
  "app load -> session list",
  "tap a chat as the list appears",
  "open long session (first time)",
  "switch to another session",
  "switch back",
  "open new-session view",
  "send first message -> own bubble",
  "open command palette",
  "open settings",
  "open context panel",
  "rename session -> list updates",
  "close session -> list updates",
  "type 40 chars in composer",
  "stream essay",
  "stream article",
] as const;
type Journey = (typeof JOURNEYS)[number];

const FORBIDDEN = ["tool", "slow", "edit", "plan", "think", "question", "approve", "essay", "article", "noisy", "limit", "crash", "steps"];
const forbidden = (text: string) => FORBIDDEN.filter((word) => text.toLowerCase().includes(word));

/** `prose` retried with the next seed if a generated suffix ever happens to spell a fake-agent keyword. */
function safeProse(seed: number, words: number): string {
  for (let at = seed; ; at++) {
    const text = prose(at, words);
    if (forbidden(text).length === 0) return text;
  }
}

function markdownTurn(run: number, turn: number, total: number): string {
  const seed = run * 100000 + turn * 100 + 7;
  const heading = `Note ${run}-${turn}`;
  const itemA = safeProse(seed + 1, 4);
  const itemB = safeProse(seed + 2, 4);
  const itemC = safeProse(seed + 3, 4);
  const snippet = safeProse(seed + 4, 3);
  const text = [
    "",
    `## ${heading}`,
    "",
    safeProse(seed, 30),
    "",
    `- first ${itemA}`,
    `- second ${itemB}`,
    `- closing ${itemC}`,
    "",
    "```ts",
    `const note${turn} = ${turn * 7 + 3};`,
    `console.log("${snippet}");`,
    "```",
    "",
    `### Record ${run}-${turn}`,
    safeProse(seed + 5, 45),
    turn === total - 1 ? `marker-${run}-long-${turn}` : "",
  ].join("\n");
  const bad = forbidden(text);
  if (bad.length > 0) throw new Error(`seed text contains fake-agent keywords ${bad.join(", ")}`);
  return text;
}

interface SeedInfo {
  longTitle: string;
  otherTitle: string;
  renameTitle: string;
  longId: string;
  longMarker: string;
  otherMarker: string;
}

async function seedHost(call: Call, project: string, run: number): Promise<SeedInfo> {
  const longTitle = `Long session ${run}`;
  const otherTitle = `Other session ${run}`;
  const renameTitle = `Rename target ${run}`;
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (;;) {
        const i = next++;
        if (i >= 37) return;
        const title = `Earlier session ${run}-${i}`;
        const text = `${safeProse(run * 10000 + i, 60)} note-${i}`;
        await session(call, project, title, 1, () => text);
      }
    }),
  );
  await session(call, project, renameTitle, 1, () => `${safeProse(run * 10000 + 500, 60)} note-rename`);
  await session(call, project, otherTitle, 1, () => `${safeProse(run * 10000 + 501, 60)} marker-other-${run}`);
  const longId = await session(call, project, longTitle, 60, (turn) => markdownTurn(run, turn, 60));
  return { longTitle, otherTitle, renameTitle, longId, longMarker: `marker-${run}-long-59`, otherMarker: `marker-other-${run}` };
}

// ---- page instrumentation -----------------------------------------------------------------------------------------

interface BenchState {
  longTasks: { start: number; duration: number }[];
  loaf: { start: number; duration: number }[];
  armed: boolean;
  events: string[];
  start: number | null;
  visibleAt: number | null;
  keys: { start: number; end: number; ms: number }[];
  typing: boolean;
  keyListener?: (event: Event) => void;
}

/** Runs in every document before the app: observers for the page timeline and the input-event timestamp capture. */
function benchInit(): void {
  const state: BenchState = { longTasks: [], loaf: [], armed: false, events: [], start: null, visibleAt: null, keys: [], typing: false };
  (window as unknown as { __bench: BenchState }).__bench = state;
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) state.longTasks.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ type: "longtask", buffered: true });
  } catch {
    // Browsers without longtask entries report zero.
  }
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) state.loaf.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ type: "long-animation-frame", buffered: true });
  } catch {
    // Browsers without long animation frame entries report zero.
  }
  for (const type of ["pointerdown", "touchstart", "mousedown", "keydown", "click", "input"]) {
    window.addEventListener(
      type,
      (event) => {
        if (!state.armed || state.start !== null || !state.events.includes(type)) return;
        state.start = event.timeStamp;
      },
      true,
    );
  }
}

interface Sample {
  ms: number;
  longTasksMs: number;
  longTasksWorstMs: number;
  longTasksCount: number;
  loafMs: number;
  loafWorstMs: number;
  loafCount: number;
  p95Ms?: number;
  keys?: number;
}

interface PageRun {
  profile: Profile;
  run: number;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession | null;
  call: Call;
  seed: SeedInfo;
  address: string;
  selected: "long" | "other" | "new" | "home" | null;
  /** On a phone, whether the sessions page (rather than the conversation) is the front page. */
  onList: boolean;
}

const TIMEOUT = 45_000;
const shotPath = (c: PageRun, journey: string) =>
  join(tmpdir(), `m4code-bench-interaction-failed-${c.profile.name}-${c.run}-${journey.replace(/[^a-z0-9]+/gi, "-")}.png`);

const quantile = (sorted: number[], fraction: number): number =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * fraction)))]!;

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

async function arm(page: Page, events: string[]): Promise<void> {
  await page.evaluate((types) => {
    const state = (window as unknown as { __bench: BenchState }).__bench;
    state.events = types;
    state.start = null;
    state.visibleAt = null;
    state.armed = true;
  }, events);
}

async function perfBetween(page: Page, start: number, end: number): Promise<Omit<Sample, "ms" | "p95Ms" | "keys">> {
  return page.evaluate(
    ({ start, end }) => {
      const state = (window as unknown as { __bench: BenchState }).__bench;
      const inside = (entries: { start: number; duration: number }[]) =>
        entries.filter((entry) => entry.start >= start && entry.start <= end);
      const sum = (entries: { duration: number }[]) => entries.reduce((total, entry) => total + entry.duration, 0);
      const worst = (entries: { duration: number }[]) => entries.reduce((most, entry) => Math.max(most, entry.duration), 0);
      const longTasks = inside(state.longTasks);
      const loaf = inside(state.loaf);
      return {
        longTasksMs: sum(longTasks),
        longTasksWorstMs: worst(longTasks),
        longTasksCount: longTasks.length,
        loafMs: sum(loaf),
        loafWorstMs: worst(loaf),
        loafCount: loaf.length,
      };
    },
    { start, end },
  );
}

async function measureAction(
  c: PageRun,
  options: {
    journey: string;
    text: string;
    events: string[];
    action: () => Promise<unknown>;
    timeout?: number;
    onscreen?: boolean;
    within?: string;
  },
): Promise<Sample> {
  await arm(c.page, options.events);
  const pending = measureShown(c.page, options.text, {
    timeout: options.timeout ?? TIMEOUT,
    onscreen: options.onscreen ?? true,
    screenshot: shotPath(c, options.journey),
    fromEvent: true,
    within: options.within,
  });
  pending.catch(() => undefined);
  await sleep(0);
  await options.action();
  const measured = await pending;
  const perf = await perfBetween(c.page, measured.start, measured.end);
  return { ms: measured.ms, ...perf };
}

async function settle(c: PageRun, ms = 140): Promise<void> {
  await c.page
    .evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 0)))))
    .catch(() => undefined);
  await sleep(ms);
}

/** Visible and not under an `inert` pane: a phone keeps the desktop sidebar and the covered page mounted behind. */
const live = (c: PageRun, locator: Locator): Locator =>
  locator.filter({ visible: true }).and(c.page.locator(":not([inert] *)")).first();

const sessionRow = (c: PageRun, title: string): Locator =>
  live(c, c.page.locator("[data-session-id]").filter({ hasText: title }));

const composer = (c: PageRun, label: string): Locator =>
  live(c, c.page.getByRole("textbox", { name: label }));

const button = (c: PageRun, name: string | RegExp): Locator => live(c, c.page.getByRole("button", { name }));

async function press(c: PageRun, locator: Locator): Promise<void> {
  if (c.profile.touch) await locator.tap({ timeout: TIMEOUT });
  else await locator.click({ timeout: TIMEOUT });
}

async function loadListUntimed(c: PageRun): Promise<void> {
  if (c.page.url() === "about:blank") {
    await c.page.goto(c.address, { waitUntil: "domcontentloaded", timeout: TIMEOUT });
    await c.page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
  }
  await shown(c.page, c.seed.longTitle, {
    timeout: TIMEOUT,
    onscreen: true,
    screenshot: shotPath(c, "load-list"),
  });
  await settle(c, 140);
  c.selected = null;
  if (c.profile.touch) c.onList = true;
}

async function ensureListOpen(c: PageRun): Promise<void> {
  if (c.page.url() === "about:blank") {
    await loadListUntimed(c);
    return;
  }
  if (c.profile.touch && !c.onList) {
    const back = button(c, "Back to sessions");
    await press(c, back);
    await shown(c.page, c.seed.longTitle, { timeout: TIMEOUT, onscreen: true, screenshot: shotPath(c, "back-to-list") });
    await settle(c, 120);
    c.onList = true;
  }
}

async function openThreadRow(c: PageRun, title: string, marker: string, selected: "long" | "other", journey: string): Promise<void> {
  await ensureListOpen(c);
  await press(c, sessionRow(c, title));
  await shown(c.page, marker, { timeout: TIMEOUT, onscreen: true, screenshot: shotPath(c, journey) });
  await settle(c);
  c.selected = selected;
  if (c.profile.touch) c.onList = false;
}

async function ensureLongOpen(c: PageRun): Promise<void> {
  if (c.selected === "long" && !(c.profile.touch && c.onList)) return;
  await openThreadRow(c, c.seed.longTitle, c.seed.longMarker, "long", "prepare-long");
}

async function ensureOtherOpen(c: PageRun): Promise<void> {
  if (c.selected === "other" && !(c.profile.touch && c.onList)) return;
  await openThreadRow(c, c.seed.otherTitle, c.seed.otherMarker, "other", "prepare-other");
}

async function ensureNewSessionView(c: PageRun): Promise<void> {
  if (c.selected === "home" && !(c.profile.touch && c.onList)) return;
  await ensureLongOpen(c);
  if (c.profile.touch) await ensureListOpen(c);
  await press(c, button(c, /^New session/));
  await shown(c.page, "What are we working on?", { timeout: TIMEOUT, onscreen: true, screenshot: shotPath(c, "prepare-new-session") });
  await settle(c);
  c.selected = "home";
  if (c.profile.touch) c.onList = false;
}

async function clearComposer(c: PageRun): Promise<void> {
  const editor = composer(c, "Message the agent");
  await editor.waitFor({ state: "visible", timeout: TIMEOUT });
  await press(c, editor);
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await c.page.keyboard.press(`${mod}+A`);
  await c.page.keyboard.press("Backspace");
  const empty = await c.page
    .waitForFunction(
      () => {
        const el = [...document.querySelectorAll('[role="textbox"]')].find(
          (node) => node.getAttribute("aria-label") === "Message the agent" && node.checkVisibility(),
        );
        return el !== undefined && (el.textContent ?? "").trim() === "";
      },
      undefined,
      { timeout: 4_000 },
    )
    .then(() => true)
    .catch(() => false);
  if (!empty) {
    await c.page.evaluate(() => {
      const el = [...document.querySelectorAll('[role="textbox"]')].find(
        (node) => node.getAttribute("aria-label") === "Message the agent" && node.checkVisibility(),
      );
      if (!el) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await c.page.keyboard.press("Backspace");
  }
  await c.page.waitForFunction(
    () => {
      const el = [...document.querySelectorAll('[role="textbox"]')].find(
        (node) => node.getAttribute("aria-label") === "Message the agent" && node.checkVisibility(),
      );
      return el === undefined || (el.textContent ?? "").trim() === "";
    },
    undefined,
    { timeout: 5_000 },
  );
}

async function setComposerText(c: PageRun, text: string): Promise<void> {
  await clearComposer(c);
  const editor = composer(c, "Message the agent");
  await press(c, editor);
  await c.page.keyboard.type(text, { delay: 5 });
  await c.page.waitForFunction(
    (wanted) => {
      const el = [...document.querySelectorAll('[role="textbox"]')].find(
        (node) => node.getAttribute("aria-label") === "Message the agent" && node.checkVisibility(),
      );
      return el !== undefined && (el.textContent ?? "").includes(wanted);
    },
    text,
    { timeout: 10_000 },
  );
}

async function openRowMenu(c: PageRun, title: string): Promise<void> {
  const row = sessionRow(c, title);
  await row.scrollIntoViewIfNeeded({ timeout: TIMEOUT }).catch(() => undefined);
  if (c.profile.touch) {
    if (c.cdp === null) throw new Error("no CDP session for touch input");
    const box = await row.boundingBox();
    if (box === null) throw new Error(`session row "${title}" has no box`);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await c.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await sleep(560);
    await c.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    await row.click({ button: "right", timeout: TIMEOUT });
  }
  await live(c, c.page.getByRole("menuitem", { name: "Rename", exact: true })).waitFor({ state: "visible", timeout: 8_000 });
}

async function measureTyping(c: PageRun, text: string): Promise<Sample> {
  const editor = composer(c, "Message the agent");
  await editor.waitFor({ state: "visible", timeout: TIMEOUT });
  await press(c, editor);
  await c.page.evaluate(() => {
    const state = (window as unknown as { __bench: BenchState }).__bench;
    state.keys = [];
    state.typing = true;
    const target = [...document.querySelectorAll('[role="textbox"]')].find(
      (node) => node.getAttribute("aria-label") === "Message the agent" && node.checkVisibility(),
    );
    if (target === undefined) throw new Error("composer not found");
    const listener = (event: Event) => {
      if (!state.typing) return;
      const key = event as KeyboardEvent;
      if (["Meta", "Control", "Alt", "Shift", "Unidentified"].includes(key.key)) return;
      const start = key.timeStamp;
      const before = target.textContent ?? "";
      const check = () => {
        if ((target.textContent ?? "") !== before) {
          // A frame callback runs before its frame is painted; the task after it runs after.
          setTimeout(() => {
            const end = performance.now();
            state.keys.push({ start, end, ms: end - start });
          }, 0);
          return;
        }
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    };
    state.keyListener = listener;
    window.addEventListener("keydown", listener, true);
  });
  await c.page.keyboard.type(text, { delay: c.profile.cpu > 1 ? 55 : 35 });
  await c.page.waitForFunction(
    (count) => {
      const state = (window as unknown as { __bench: BenchState }).__bench;
      return state.keys.length >= count;
    },
    text.length,
    { timeout: 25_000 },
  );
  const keys = await c.page.evaluate(() => {
    const state = (window as unknown as { __bench: BenchState }).__bench;
    state.typing = false;
    if (state.keyListener !== undefined) window.removeEventListener("keydown", state.keyListener, true);
    return state.keys;
  });
  const values = keys.map((key) => key.ms).toSorted((a, b) => a - b);
  if (values.length < text.length) throw new Error(`only ${values.length} of ${text.length} keypresses were measured`);
  const start = Math.min(...keys.map((key) => key.start));
  const end = Math.max(...keys.map((key) => key.end));
  const perf = await perfBetween(c.page, start, end);
  return {
    ms: quantile(values, 0.5),
    p95Ms: quantile(values, 0.95),
    keys: values.length,
    ...perf,
  };
}

// ---- the profiled journeys ----------------------------------------------------------------------------------------

async function runProfile(c: PageRun, selected: (name: Journey) => boolean): Promise<Map<Journey, Sample>> {
  const out = new Map<Journey, Sample>();
  const record = (name: Journey, sample: Sample) => {
    out.set(name, sample);
    const extra = sample.p95Ms !== undefined ? `, p95 ${sample.p95Ms.toFixed(1)} ms` : "";
    console.log(
      `  ${c.profile.name} run ${c.run}: ${name}: ${sample.ms.toFixed(1)} ms${extra}, long tasks ${sample.longTasksMs.toFixed(1)} ms` +
        (name.startsWith("stream") ? `, LoAF ${sample.loafMs.toFixed(1)} ms` : ""),
    );
  };

  if (selected("app load -> session list")) {
    await arm(c.page, []);
    await c.page.goto(c.address, { waitUntil: "commit", timeout: TIMEOUT });
    const measured = await measureShown(c.page, c.seed.longTitle, {
      timeout: TIMEOUT,
      onscreen: true,
      screenshot: shotPath(c, "app-load"),
      start: 0,
    });
    const perf = await perfBetween(c.page, measured.start, measured.end);
    record("app load -> session list", { ms: measured.ms, ...perf });
    await c.page.waitForLoadState("load", { timeout: 30_000 }).catch(() => undefined);
    await c.page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
    await settle(c, 180);
    c.selected = null;
    if (c.profile.touch) c.onList = true;
  }

  // Nothing waits for the page to go quiet, so work put off until after the first paint is counted against the tap.
  if (selected("tap a chat as the list appears")) {
    await c.page.goto(c.address, { waitUntil: "commit", timeout: TIMEOUT });
    await shown(c.page, c.seed.longTitle, { timeout: TIMEOUT, onscreen: true, screenshot: shotPath(c, "early-tap") });
    const sample = await measureAction(c, {
      journey: "early-tap",
      text: c.seed.longMarker,
      events: ["pointerdown", "touchstart"],
      action: () => press(c, sessionRow(c, c.seed.longTitle)),
    });
    record("tap a chat as the list appears", sample);
    c.selected = "long";
    if (c.profile.touch) c.onList = false;
    await c.page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
    await settle(c, 180);
    // Start over so the next journey opens the long chat for the first time again.
    await c.page.goto("about:blank");
    await loadListUntimed(c);
  }

  if (selected("open long session (first time)")) {
    await ensureListOpen(c);
    const sample = await measureAction(c, {
      journey: "open-long",
      text: c.seed.longMarker,
      events: ["pointerdown", "touchstart"],
      action: () => press(c, sessionRow(c, c.seed.longTitle)),
    });
    c.selected = "long";
    if (c.profile.touch) c.onList = false;
    record("open long session (first time)", sample);
    await settle(c, 180);
  }

  if (selected("switch to another session")) {
    await ensureLongOpen(c);
    if (c.profile.touch) await ensureListOpen(c);
    const sample = await measureAction(c, {
      journey: "switch-other",
      text: c.seed.otherMarker,
      events: ["pointerdown", "touchstart"],
      action: () => press(c, sessionRow(c, c.seed.otherTitle)),
    });
    c.selected = "other";
    if (c.profile.touch) c.onList = false;
    record("switch to another session", sample);
    await settle(c);
  }

  if (selected("switch back")) {
    await ensureOtherOpen(c);
    if (c.profile.touch) await ensureListOpen(c);
    const sample = await measureAction(c, {
      journey: "switch-back",
      text: c.seed.longMarker,
      events: ["pointerdown", "touchstart"],
      action: () => press(c, sessionRow(c, c.seed.longTitle)),
    });
    c.selected = "long";
    if (c.profile.touch) c.onList = false;
    record("switch back", sample);
    await settle(c);
  }

  if (selected("open new-session view")) {
    await ensureLongOpen(c);
    if (c.profile.touch) await ensureListOpen(c);
    const sample = await measureAction(c, {
      journey: "new-session",
      text: "What are we working on?",
      events: ["pointerdown", "touchstart"],
      action: () => press(c, button(c, /^New session/)),
    });
    c.selected = "home";
    if (c.profile.touch) c.onList = false;
    record("open new-session view", sample);
    await settle(c, 220);
  }

  if (selected("send first message -> own bubble")) {
    await ensureNewSessionView(c);
    const token = `fresh-${c.profile.name}-${c.run}`;
    const editor = composer(c, "First message");
    await editor.waitFor({ state: "visible", timeout: TIMEOUT });
    await press(c, editor);
    await c.page.keyboard.type(token, { delay: 5 });
    await c.page.waitForFunction(
      (wanted) => {
        const el = [...document.querySelectorAll('[role="textbox"]')].find(
          (node) => node.getAttribute("aria-label") === "First message" && node.checkVisibility(),
        );
        if (el === undefined || !(el.textContent ?? "").includes(wanted)) return false;
        const send = [...document.querySelectorAll('button[aria-label="Start the session"]')].find((node) => node.checkVisibility());
        return send instanceof HTMLButtonElement && !send.disabled;
      },
      token,
      { timeout: 10_000 },
    );
    const sample = await measureAction(c, {
      journey: "send-first",
      text: token,
      within: '[data-slot="message"][data-align="end"]',
      events: ["pointerdown", "touchstart"],
      action: () => press(c, button(c, "Start the session")),
    });
    c.selected = "new";
    if (c.profile.touch) c.onList = false;
    record("send first message -> own bubble", sample);
    await shown(c.page, `ok: ${token}`, { timeout: TIMEOUT, onscreen: true, screenshot: shotPath(c, "first-reply") });
    await settle(c);
  }

  if (!c.profile.touch && selected("open command palette")) {
    if (c.page.url() === "about:blank") await loadListUntimed(c);
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    const sample = await measureAction(c, {
      journey: "command-palette",
      text: "Go to session",
      events: ["keydown"],
      action: () => c.page.keyboard.press(`${mod}+Shift+P`),
    });
    record("open command palette", sample);
    await c.page.keyboard.press("Escape");
    await settle(c, 180);
  }

  if (selected("open settings")) {
    if (c.page.url() === "about:blank") await loadListUntimed(c);
    if (c.profile.touch) await ensureListOpen(c);
    const sample = await measureAction(c, {
      journey: "settings",
      text: "Settings",
      events: ["pointerdown", "touchstart"],
      action: () => press(c, button(c, "Settings")),
    });
    record("open settings", sample);
    await press(c, button(c, "Close settings"));
    await button(c, "Close settings").waitFor({ state: "hidden", timeout: TIMEOUT }).catch(() => undefined);
    await settle(c, 180);
  }

  if (selected("open context panel")) {
    await ensureLongOpen(c);
    if (!c.profile.touch) {
      const toggle = button(c, "Toggle context");
      if ((await toggle.getAttribute("aria-pressed")) === "true") {
        await press(c, toggle);
        await c.page
          .getByText("GitHub", { exact: true })
          .filter({ visible: true })
          .first()
          .waitFor({ state: "hidden", timeout: 5_000 })
          .catch(() => undefined);
        await settle(c, 300);
      }
    }
    const sample = await measureAction(c, {
      journey: "context-panel",
      text: "GitHub",
      events: ["pointerdown", "touchstart"],
      action: () => press(c, button(c, c.profile.touch ? "Open context" : "Toggle context")),
    });
    record("open context panel", sample);
    if (c.profile.touch) await c.page.keyboard.press("Escape");
    else await press(c, button(c, "Toggle context"));
    await c.page
      .getByText("GitHub", { exact: true })
      .filter({ visible: true })
      .first()
      .waitFor({ state: "hidden", timeout: 5_000 })
      .catch(() => undefined);
    await settle(c, 260);
  }

  if (selected("rename session -> list updates")) {
    await ensureListOpen(c);
    await openRowMenu(c, c.seed.renameTitle);
    await press(c, live(c, c.page.getByRole("menuitem", { name: "Rename", exact: true })));
    const editor = live(c, c.page.getByLabel("Session title"));
    await editor.waitFor({ state: "visible", timeout: TIMEOUT });
    const renamed = `Renamed ${c.run}`;
    await editor.fill(renamed);
    const sample = await measureAction(c, {
      journey: "rename-session",
      text: renamed,
      events: ["keydown"],
      action: () => editor.press("Enter"),
    });
    record("rename session -> list updates", sample);
    await settle(c);
    // Let the host catch up with the optimistic rename before the next menu reads the row.
    await sleep(150);
  }

  if (selected("close session -> list updates")) {
    await ensureListOpen(c);
    const renamed = `Renamed ${c.run}`;
    const target = (await sessionRow(c, renamed).isVisible().catch(() => false)) ? renamed : c.seed.renameTitle;
    await openRowMenu(c, target);
    const close = live(c, c.page.getByRole("menuitem", { name: "Close", exact: true }));
    const sample = await measureAction(c, {
      journey: "close-session",
      text: "Closed",
      events: ["pointerdown", "touchstart"],
      action: () => press(c, close),
    });
    record("close session -> list updates", sample);
    await settle(c, 200);
  }

  if (selected("type 40 chars in composer")) {
    await ensureLongOpen(c);
    await clearComposer(c);
    // 40 characters, none of them part of a fake-agent keyword.
    const text = "warm wind moves across the quiet valleys";
    if (text.length !== 40) throw new Error(`typing sample is ${text.length} characters`);
    const sample = await measureTyping(c, text);
    record("type 40 chars in composer", sample);
    await settle(c, 120);
  }

  // One reply that is a single enormous paragraph, the worst case, and one shaped as agents usually write.
  for (const [journey, word, last, turns] of [
    ["stream essay", "essay", "Sentence 400 of a long reply", 61],
    ["stream article", "article", "The article ends here.", 62],
  ] as const) {
    if (!selected(journey)) continue;
    await ensureLongOpen(c);
    await setComposerText(c, word);
    const send = button(c, "Send message");
    await send.waitFor({ state: "visible", timeout: TIMEOUT });
    for (let tries = 0; ; tries++) {
      if (await send.isEnabled()) break;
      if (tries > 100) throw new Error("send button stayed disabled");
      await sleep(30);
    }
    const sample = await measureAction(c, {
      journey,
      text: last,
      events: ["pointerdown", "touchstart"],
      timeout: 120_000,
      action: () => press(c, send),
    });
    record(journey, sample);
    await answered(c.call, c.seed.longId, out.has("stream essay") ? turns : 61);
    await settle(c, 140);
  }

  return out;
}

// ---- run ----------------------------------------------------------------------------------------------------------

const profileNames = (profile: Profile) =>
  JOURNEYS.filter((name) => !(profile.touch && name === "open command palette"));
const matches = (name: Journey) => ONLY === undefined || name.toLowerCase().includes(ONLY);
const anyWanted = PROFILES.some((profile) => profileNames(profile).some(matches));
if (!anyWanted) throw new Error(`no journey matches --only ${JSON.stringify(args.only)}`);

const rig = createCleanup("m4code-bench-interaction-");
const cleanups = rig.cleanups;
const results = new Map<string, Map<Journey, Sample[]>>();
let browser: Browser | undefined;

async function launchContext(profile: Profile, host: { port: number; token: string }, run: number, call: Call, seed: SeedInfo): Promise<PageRun> {
  if (browser === undefined) throw new Error("browser not launched");
  const device = profile.device === null ? null : devices[profile.device];
  const options = device === null
    ? { viewport: profile.viewport }
    : (() => {
        const { defaultBrowserType: _, ...iphone } = device;
        return iphone;
      })();
  const context = await browser.newContext(options);
  await context.addInitScript(
    (saved) => {
      try {
        if (localStorage.getItem("m4code.hosts") === null) localStorage.setItem("m4code.hosts", saved);
      } catch {
        // about:blank has no storage of its own.
      }
    },
    JSON.stringify({
      hosts: [{ id: `ws://127.0.0.1:${host.port}/ws`, name: "bench", url: `ws://127.0.0.1:${host.port}/ws`, token: host.token }],
      dismissedPeerIds: [],
    }),
  );
  await context.addInitScript(benchInit);
  const page = await context.newPage();
  page.setDefaultTimeout(TIMEOUT);
  let cdp: CDPSession | null = null;
  if (profile.cpu > 1) {
    cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
  }
  return {
    profile,
    run,
    context,
    page,
    cdp,
    call,
    seed,
    address: `http://127.0.0.1:${webPort}/`,
    selected: null,
    onList: false,
  };
}

let webPort = 0;

try {
  const files = staticServer(resolve(args.dist));
  webPort = await listen(files);
  cleanups.push(() => {
    (files as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    files.close();
  });
  browser = await chromium.launch();
  cleanups.push(() => browser?.close());

  for (let run = 1; run <= RUNS; run++) {
    console.log(`run ${run}`);
    for (const profile of PROFILES) {
      const wanted = profileNames(profile).filter(matches);
      if (wanted.length === 0) continue;
      // Each profile gets a host of its own: the journeys rename and close sessions and start new ones.
      const host = await startHost({ work: rig.dir, run: `${run}-${profile.name}`, hostRoot: args.host, cleanups });
      const call = await owner(host.port, host.token, cleanups);
      const seeded = Date.now();
      const seed = await seedHost(call, host.project, run);
      console.log(`  ${profile.name}: seeded 40 sessions (${((Date.now() - seeded) / 1000).toFixed(1)} s)`);
      const c = await launchContext(profile, host, run, call, seed);
      try {
        const samples = await runProfile(c, (name) => wanted.includes(name));
        let perProfile = results.get(profile.name);
        if (perProfile === undefined) results.set(profile.name, (perProfile = new Map()));
        for (const [journey, sample] of samples) {
          perProfile.set(journey, [...(perProfile.get(journey) ?? []), sample]);
        }
      } catch (error) {
        const picture = join(tmpdir(), `m4code-bench-interaction-failed-${profile.name}-${run}.png`);
        await c.page.screenshot({ path: picture }).catch(() => undefined);
        console.error(`benchmark failed in ${profile.name} run ${run}, screenshot in ${picture}`);
        throw error;
      } finally {
        await c.context.close().catch(() => undefined);
        await host.stop();
      }
    }
  }

  interface SummaryRow {
    profile: string;
    journey: string;
    "median ms": number | null;
    "p95 ms": number | null;
    "long tasks sum ms": number | null;
    "long tasks worst ms": number | null;
    "LoAF sum ms": number | null;
    "LoAF worst ms": number | null;
  }
  const summary: SummaryRow[] = [];
  const jsonProfiles: Record<string, Record<string, unknown>> = {};
  for (const [profile, journeys] of results) {
    jsonProfiles[profile] = {};
    for (const [journey, samples] of journeys) {
      const row: SummaryRow = {
        profile,
        journey,
        "median ms": Math.round(median(samples.map((sample) => sample.ms)) * 10) / 10,
        "p95 ms": samples.some((sample) => sample.p95Ms !== undefined)
          ? Math.round(median(samples.map((sample) => sample.p95Ms ?? sample.ms)) * 10) / 10
          : null,
        "long tasks sum ms": Math.round(median(samples.map((sample) => sample.longTasksMs)) * 10) / 10,
        "long tasks worst ms": journey.startsWith("stream")
          ? Math.round(median(samples.map((sample) => sample.longTasksWorstMs)) * 10) / 10
          : null,
        "LoAF sum ms": journey.startsWith("stream")
          ? Math.round(median(samples.map((sample) => sample.loafMs)) * 10) / 10
          : null,
        "LoAF worst ms": journey.startsWith("stream")
          ? Math.round(median(samples.map((sample) => sample.loafWorstMs)) * 10) / 10
          : null,
      };
      summary.push(row);
      jsonProfiles[profile]![journey] = {
        medianMs: row["median ms"],
        p95Ms: row["p95 ms"],
        longTasksMs: row["long tasks sum ms"],
        longTasksWorstMs: row["long tasks worst ms"],
        loafMs: row["LoAF sum ms"],
        loafWorstMs: row["LoAF worst ms"],
        samples,
      };
    }
  }
  console.table(summary);
  if (args.json !== undefined) {
    writeFileSync(
      args.json,
      JSON.stringify(
        {
          runs: RUNS,
          dist: resolve(args.dist),
          host: resolve(args.host),
          only: args.only ?? null,
          profiles: jsonProfiles,
        },
        null,
        2,
      ),
    );
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await rig.dispose();
  process.exit(process.exitCode ?? 0);
}
