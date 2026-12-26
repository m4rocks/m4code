// What a phone on a bad link sees: the built web client (`vp build` first) served as Vercel serves it (HTTP/2, brotli,
// immutable assets) and a real host with the fake agent behind TLS, as `tailscale serve` puts it, both behind one
// throttled link. Times each journey in Chromium at iPhone size.
//
//   node scripts/bench-remote.ts [--profile plane|3g|lan] [--runs 3] [--dist <folder>] [--host <checkout>] [--json <file>]
//
// `--dist` and `--host` point at another build, such as a copy of the last release, to compare the two.
//
// The link adds latency and shares one bandwidth budget per direction, and a new connection costs a round trip. It does
// not model TCP loss or slow start, so the numbers compare two builds rather than predict one flight.

import { createHash, X509Certificate } from "node:crypto";
import { writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { parseArgs } from "node:util";

import { chromium, devices, type Browser, type BrowserContext, type Page } from "playwright";

import {
  certificate,
  createCleanup,
  listen,
  owner,
  prose,
  session as seedSession,
  shown as rigShown,
  sleep,
  startHost,
  staticServer,
  type Call,
} from "./lib/bench-rig.ts";

const root = resolve(import.meta.dirname, "..");
const { values: args } = parseArgs({
  options: {
    profile: { type: "string", default: "plane" },
    runs: { type: "string", default: "3" },
    dist: { type: "string", default: join(root, "dist") },
    host: { type: "string", default: root },
    json: { type: "string" },
  },
});

const PROFILES = {
  /** Airplane wifi: a long way up and back, and not much room. */
  plane: { rtt: 800, down: 500, up: 200 },
  "3g": { rtt: 300, down: 1500, up: 500 },
  lan: { rtt: 2, down: 100_000, up: 100_000 },
} as const;
const profile = PROFILES[args.profile as keyof typeof PROFILES] ?? PROFILES.plane;
const RUNS = Number(args.runs);
const PACKET = 1400;
/** What a link holds before the sender is made to wait, so the host sees a slow reader as it would. */
const QUEUE_BYTES = 64 * 1024;

// ---- the link ------------------------------------------------------------------------------------------------------

/** One direction of the one radio link every connection shares. */
class Lane {
  bytes = 0;
  #freeAt = 0;
  readonly #perMs: number;

  constructor(kbit: number) {
    this.#perMs = (kbit * 1000) / 8 / 1000;
  }

  carry(from: Socket, to: Socket): void {
    let queued = 0;
    let last = 0;
    const waiting: (() => void)[] = [];
    const later = (run: () => void) => {
      // Timers of different lengths can fire out of order, so each one takes whatever is next in line.
      waiting.push(run);
      last = Math.max(last, this.#freeAt + profile.rtt / 2);
      setTimeout(() => waiting.shift()!(), Math.max(0, last - performance.now()));
    };
    from.on("data", (chunk: Buffer) => {
      for (let at = 0; at < chunk.length; at += PACKET) {
        const piece = chunk.subarray(at, at + PACKET);
        this.bytes += piece.length;
        queued += piece.length;
        this.#freeAt = Math.max(performance.now(), this.#freeAt) + piece.length / this.#perMs;
        later(() => {
          queued -= piece.length;
          if (!to.destroyed) to.write(piece);
          if (queued < QUEUE_BYTES) from.resume();
        });
      }
      if (queued >= QUEUE_BYTES) from.pause();
    });
    from.on("end", () => later(() => to.end()));
  }
}

const up = new Lane(profile.up);
const down = new Lane(profile.down);
const links = new Set<Socket>();
let dead = false;

function throttle(target: number): Server {
  return createServer((client) => {
    client.on("error", () => undefined);
    if (dead) return void client.destroy();
    const upstream = connect(target, "127.0.0.1");
    upstream.on("error", () => client.destroy());
    for (const socket of [client, upstream]) {
      links.add(socket);
      socket.on("close", () => links.delete(socket));
    }
    // The handshake's round trip: nothing the client says is heard before it.
    client.pause();
    setTimeout(() => {
      up.carry(client, upstream);
      down.carry(upstream, client);
      client.resume();
    }, profile.rtt);
    client.on("close", () => upstream.destroy());
  });
}

// ---- the servers ---------------------------------------------------------------------------------------------------

const rig = createCleanup("m4code-bench-remote-");
const work = rig.dir;
const cleanups = rig.cleanups;

/** The same session seeding as the shared rig, with marker text in each turn. */
const session = (call: Call, cwd: string, title: string, turns: number, seed: number) =>
  seedSession(call, cwd, title, turns, (turn) => `${prose(seed + turn, 250)} marker-${seed}-${turn}`);

// ---- the journeys --------------------------------------------------------------------------------------------------

interface Sample {
  readonly ms: number;
  readonly down: number;
  readonly up: number;
}
const results = new Map<string, Sample[]>();
/** How often a dropped link threw the user out of the conversation they were in. */
let lost = 0;
let reloads = 0;
const TIMEOUT = args.profile === "lan" ? 20_000 : 180_000;

async function timed(name: string, run: () => Promise<unknown>, since = performance.now()): Promise<void> {
  const [before, sent, start] = [down.bytes, up.bytes, since];
  await run();
  const sample = { ms: performance.now() - start, down: down.bytes - before, up: up.bytes - sent };
  results.set(name, [...(results.get(name) ?? []), sample]);
  console.log(`  ${name}: ${(sample.ms / 1000).toFixed(2)} s, ${Math.round(sample.down / 1024)} KiB down, ${Math.round(sample.up / 1024)} KiB up`);
}

// Looked for on every frame: a locator's own wait backs off to 500 ms between looks, which is most of a round trip.
const shown = (page: Page, text: string) =>
  rigShown(page, text, { timeout: TIMEOUT, screenshot: join(tmpdir(), "m4code-bench-remote-failed.png") });

/** Waits until the link has carried nothing for a moment, so one journey's leftovers are not billed to the next. */
async function quiet(): Promise<void> {
  for (let last = -1; last !== down.bytes + up.bytes; ) {
    last = down.bytes + up.bytes;
    await sleep(profile.rtt * 2 + 500);
  }
}

async function launchBrowser(tls: { cert: Buffer }): Promise<Browser> {
  // Trusting this one key, rather than ignoring certificate errors, keeps the browser's HTTP cache working.
  const key = new X509Certificate(tls.cert).publicKey.export({ type: "spki", format: "der" });
  const browser = await chromium.launch({ args: [`--ignore-certificate-errors-spki-list=${createHash("sha256").update(key).digest("base64")}`] });
  cleanups.push(() => browser.close());
  return browser;
}

async function phone(browser: Browser, token: string, hostPort: number): Promise<BrowserContext> {
  const { defaultBrowserType: _, ...iphone } = devices["iPhone 15"];
  const context = await browser.newContext(iphone);
  await context.addInitScript(
    (saved) => {
      if (localStorage.getItem("m4code.hosts") === null) localStorage.setItem("m4code.hosts", saved);
    },
    JSON.stringify({ hosts: [{ id: `wss://127.0.0.1:${hostPort}/ws`, name: "bench", url: `wss://127.0.0.1:${hostPort}/ws`, token }], dismissedPeerIds: [] }),
  );
  return context;
}

async function journeys(browser: Browser, run: number, ends: { web: number; ws: number; token: string; project: string; call: Call }) {
  const { call, project } = ends;
  const long = `Long session ${run}`;
  const other = `Other session ${run}`;
  await session(call, project, long, 30, run * 1000 + 1);
  const otherId = await session(call, project, other, 3, run * 1000 + 501);
  const last = `marker-${run * 1000 + 1}-29`;

  const context = await phone(browser, ends.token, ends.ws);
  let page = await context.newPage();
  const address = `https://127.0.0.1:${ends.web}/`;
  await quiet();
  await timed("paired, empty cache: session list", async () => {
    await page.goto(address, { waitUntil: "commit", timeout: TIMEOUT });
    await shown(page, long);
  });
  await timed("paired, empty cache: open a long session", async () => {
    await page.getByText(long).filter({ visible: true }).first().tap();
    await shown(page, last);
  });
  // The service worker fetches what the page loaded, so the next launch is a warm one.
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await quiet();
  await page.close();

  const renamed = `Renamed while away ${run}`;
  await session(call, project, renamed, 1, run * 1000 + 801);
  page = await context.newPage();
  // Both marks count from the tap on the icon.
  const launched = performance.now();
  await page.goto(address, { waitUntil: "commit", timeout: TIMEOUT });
  await timed("relaunch: cached list", () => shown(page, long), launched);
  await timed("relaunch: list up to date", () => shown(page, renamed), launched);
  await quiet();
  await timed("relaunch: reopen the long session", async () => {
    await page.getByText(long).filter({ visible: true }).first().tap();
    await shown(page, last);
  });
  await quiet();
  await page.getByRole("button", { name: /back/i }).filter({ visible: true }).first().tap();
  await timed("open another session", async () => {
    await page.getByText(other).filter({ visible: true }).first().tap();
    await shown(page, `marker-${run * 1000 + 501}-2`);
  });
  await quiet();
  await timed("first terminal open", async () => {
    await page.getByRole("button", { name: "Open terminal" }).filter({ visible: true }).first().tap();
    await page.locator(".xterm").filter({ visible: true }).first().waitFor({ timeout: TIMEOUT });
  });
  await quiet();
  await page.getByRole("button", { name: /back/i }).filter({ visible: true }).first().tap();

  const words = `ping ${run} from the phone`;
  const box = page.getByRole("textbox").filter({ visible: true }).first();
  await box.tap();
  await box.pressSequentially(words);
  const send = page.getByRole("button", { name: "Send message" });
  await timed("send: own message shows", async () => {
    await send.tap();
    await shown(page, words);
  });
  await timed("send: reply shows", () => shown(page, `ok: ${words}`));
  await quiet();

  // The link drops, the desktop goes on, and the link comes back.
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations++;
  });
  dead = true;
  for (const socket of links) socket.destroy();
  const missed = `sent while offline ${run}`;
  await call("message.send", { threadId: otherId, text: missed, attachments: [], steer: false });
  await sleep(3000);
  dead = false;
  await timed("reconnect: what was missed shows", async () => {
    const reply = page.getByText(`ok: ${missed}`).filter({ visible: true }).first();
    const row = page.getByRole("button").getByText(other).filter({ visible: true }).first();
    // An app that threw the user back to the list costs them the tap that gets back.
    for (const deadline = performance.now() + TIMEOUT; !(await reply.isVisible()); await sleep(50)) {
      if (performance.now() > deadline) throw new Error("the missed reply never showed");
      if (!(await row.isVisible())) continue;
      lost++;
      await row.tap();
      await shown(page, `ok: ${missed}`);
      return;
    }
  });
  if (navigations > 0) reloads++;

  await context.close();
}

// ---- run -----------------------------------------------------------------------------------------------------------

try {
  const tls = certificate(work);
  const files = staticServer(resolve(args.dist!), tls);
  const web = await listen(throttle(await listen(files as unknown as Server)));
  const browser = await launchBrowser(tls);

  console.log(`profile ${args.profile}: ${profile.rtt} ms round trip, ${profile.down} kbit/s down, ${profile.up} kbit/s up`);
  for (let run = 1; run <= RUNS; run++) {
    console.log(`run ${run}`);
    // A host of its own, so no run lists or syncs what the one before it made.
    const host = await startHost({ work, run, hostRoot: args.host!, cleanups });
    const call = await owner(host.port, host.token, cleanups);
    const front = createTlsServer(tls, (client) => {
      const upstream = connect(host.port, "127.0.0.1");
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.pipe(upstream).pipe(client);
    });
    const ws = await listen(throttle(await listen(front)));
    await journeys(browser, run, { web, ws, token: host.token, project: host.project, call });
    await host.stop();
  }
  const median = (numbers: number[]) => numbers.toSorted((a, b) => a - b)[Math.floor(numbers.length / 2)]!;
  const summary = [...results].map(([journey, samples]) => ({
    journey,
    ms: Math.round(median(samples.map((s) => s.ms))),
    downKiB: Math.round(median(samples.map((s) => s.down)) / 1024),
    upKiB: Math.round(median(samples.map((s) => s.up)) / 1024),
  }));
  console.table(summary);
  console.log(`thrown out of the open session by a dropped link: ${lost} of ${RUNS}; page reloaded: ${reloads} of ${RUNS}`);
  if (args.json !== undefined) writeFileSync(args.json, JSON.stringify({ profile: args.profile, runs: RUNS, dist: args.dist, host: args.host, lost, reloads, summary }, null, 2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await rig.dispose();
  process.exit(process.exitCode ?? 0);
}
