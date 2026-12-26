// Shared pieces of the benchmark scripts: temporary folders, a static server for the built client, a real host with
// the fake agent, the owner WebSocket client, and the page helpers that wait for what a user expects to see.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createSecureServer, type Http2SecureServer } from "node:http2";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import type { Page } from "playwright";

const repository = resolve(import.meta.dirname, "../..");

export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A scratch folder and the cleanups that release everything created in it, in reverse order. */
export interface CleanupBag {
  readonly dir: string;
  readonly cleanups: (() => unknown)[];
  dispose: () => Promise<void>;
}

export function createCleanup(prefix: string): CleanupBag {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanups: (() => unknown)[] = [() => rmSync(dir, { recursive: true, force: true })];
  return {
    dir,
    cleanups,
    dispose: async () => {
      for (const cleanup of cleanups.reverse()) await cleanup();
      cleanups.length = 0;
    },
  };
}

export const listen = (server: NetServer): Promise<number> =>
  new Promise((done) => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));

export function certificate(work: string): { key: Buffer; cert: Buffer } {
  const key = join(work, "key.pem");
  const cert = join(work, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".json": "application/json",
};

export function staticServer(folder: string): Server;
export function staticServer(folder: string, tls: { key: Buffer; cert: Buffer }): Http2SecureServer;
export function staticServer(folder: string, tls?: { key: Buffer; cert: Buffer }): Server | Http2SecureServer {
  const packed = new Map<string, Buffer>();
  const handler = (request: { url?: string }, response: { writeHead(status: number, headers: Record<string, string>): unknown; end(body: Buffer): unknown }) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "https://x").pathname);
    let file = join(folder, path);
    if (!file.startsWith(folder) || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(folder, "index.html");
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    let body = readFileSync(file);
    const headers: Record<string, string> = {
      "content-type": type,
      "cache-control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    };
    if (/text|javascript|json|svg|wasm/.test(type)) {
      let small = packed.get(file);
      if (small === undefined) packed.set(file, (small = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })));
      body = small;
      headers["content-encoding"] = "br";
    }
    response.writeHead(200, headers);
    response.end(body);
  };
  return tls === undefined ? createHttpServer(handler) : createSecureServer(tls, handler);
}

export interface BenchHost {
  readonly port: number;
  readonly token: string;
  readonly project: string;
  readonly data: string;
  readonly home: string;
  readonly stop: () => Promise<void>;
}

/** Starts a host of its own in its own data, home, project and fake-agent folders, so runs never share state. */
export async function startHost(options: {
  work: string;
  run: number | string;
  hostRoot: string;
  cleanups: (() => unknown)[];
}): Promise<BenchHost> {
  const { work, run, hostRoot, cleanups } = options;
  const data = join(work, String(run), "data");
  const project = join(work, String(run), "project");
  const home = join(work, String(run), "home");
  const agent = join(work, String(run), "fake");
  for (const folder of [data, project, home, agent]) mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", project]);
  const fake = join(repository, "tests/fake-agent/fake-agent.ts");
  const probe = createServer();
  const port = await listen(probe);
  probe.close();
  const host = spawn(process.execPath, [join(resolve(hostRoot), "host/main.ts"), "--host", "--port", String(port), "--data", data], {
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
      M4CODE_DATA_DIR: data, M4CODE_HOST_NAME: "bench", M4CODE_ACP_SERVER: `node ${fake}`, FAKE_AGENT_STATE: agent, SHELL: "/bin/sh",
    },
    stdio: ["ignore", "ignore", "inherit"],
    // Its own process group, so stopping it also stops the fake agents it started.
    detached: process.platform !== "win32",
  });
  const stop = async (): Promise<void> => {
    if (host.exitCode !== null || host.signalCode !== null) return;
    const exited = new Promise<void>((done) => host.once("exit", () => done()));
    try {
      if (process.platform !== "win32" && host.pid !== undefined) process.kill(-host.pid, "SIGKILL");
      else host.kill("SIGKILL");
    } catch {
      host.kill("SIGKILL");
    }
    await Promise.race([exited, sleep(5_000)]);
  };
  cleanups.push(stop);
  for (let tries = 0; ; tries++) {
    try {
      const advert = JSON.parse(readFileSync(join(data, "host.json"), "utf8"));
      if (advert.pid === host.pid) {
        return { port, token: advert.token as string, project, data, home, stop };
      }
    } catch {
      // Not written yet.
    }
    if (tries > 600) throw new Error("the host did not start");
    await sleep(50);
  }
}

type Json = any; // oxlint-disable-line

/** A client beside the app, to seed sessions and read host state while the page under test looks on. */
export async function owner(port: number, token: string, cleanups: (() => unknown)[]) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?protocol=2&token=${token}`);
  const waiting = new Map<number, { resolve: (value: Json) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let next = 0;
  socket.onmessage = (message) => {
    const frame = JSON.parse(String(message.data));
    const call = waiting.get(frame.id);
    if (call === undefined) return;
    waiting.delete(frame.id);
    clearTimeout(call.timer);
    if (frame.error) call.reject(new Error(frame.error.message));
    else call.resolve(frame.result);
  };
  socket.onclose = () => {
    for (const call of waiting.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("the host connection closed"));
    }
    waiting.clear();
  };
  await new Promise((done, failed) => {
    socket.onopen = done;
    socket.onerror = failed;
  });
  cleanups.push(() => socket.close());
  const call = (method: string, params: Json = {}): Promise<Json> =>
    new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`Timed out: ${method}`));
      }, 60_000);
      waiting.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params: { commandId: crypto.randomUUID(), ...params } }));
    });
  await call("host.hello", { clientKind: "web", clientId: "bench-owner", deviceName: "bench owner", protocolVersion: 2 });
  return call;
}

export type Call = Awaited<ReturnType<typeof owner>>;

/** Words that compress about as prose and code do, the same on every run. */
export function prose(seed: number, words: number): string {
  const list = "the host session reads writes sends a reply over socket client turn entry phone link wifi fast cache render list open close file diff test build agent model".split(" ");
  let state = seed * 2654435761;
  return Array.from({ length: words }, () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return `${list[state % list.length]}${state % 7 === 0 ? (state >>> 8).toString(36) : ""}`;
  }).join(" ");
}

/** Until the turn that was just sent has its answer: right after a send, a turn not yet started looks idle too. */
export async function answered(call: Call, id: string, turns: number): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const detail = await call("threads.get", { id });
    const replies = detail.entries.filter((entry: Json) => "Agent" in entry).length;
    if (replies >= turns && detail.state.turnStartedAt === null && detail.state.queued.length === 0) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${turns} answered turns in ${id}`);
    await sleep(20);
  }
}

/** Creates a session and runs `turns` exchanges through it, each turn's prompt from `text(turn)`. */
export async function session(
  call: Call,
  cwd: string,
  title: string,
  turns: number,
  text: (turn: number) => string,
): Promise<string> {
  const thread = await call("threads.create", { cwd, harness: "claude", attachments: [], side: false, worktree: false });
  for (let turn = 0; turn < turns; turn++) {
    await call("message.send", { threadId: thread.id, text: text(turn), attachments: [], steer: false });
    await answered(call, thread.id, turn + 1);
  }
  await call("threads.rename", { id: thread.id, title });
  return thread.id;
}

interface ShownArg {
  wanted: string;
  onscreen: boolean;
  measure: boolean;
  start: number;
  fromEvent: boolean;
  within: string | null;
}

interface BenchPageState {
  start?: number | null;
  visibleAt?: number | null;
}

/** Browser-side predicate: the text is in the document and rendered, optionally on screen and not transparent. */
function textNodeShown(arg: ShownArg): unknown {
  const state = (window as unknown as { __bench?: BenchPageState }).__bench;
  if (arg.measure && arg.fromEvent && (state?.start ?? null) === null) return false;
  const start = arg.measure ? (arg.fromEvent ? state!.start! : arg.start) : 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let found = false;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (!node.textContent!.includes(arg.wanted)) continue;
    const element = node.parentElement;
    if (element === null || element.closest("[inert]") !== null) continue;
    if (arg.within !== null && element.closest(arg.within) === null) continue;
    if (arg.onscreen && element.closest(".sr-only") !== null) continue;
    if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: arg.onscreen })) continue;
    if (arg.onscreen) {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) continue;
      let clipped = false;
      for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        const box = parent.getBoundingClientRect();
        if (rect.bottom <= box.top || rect.top >= box.bottom || rect.right <= box.left || rect.left >= box.right) {
          clipped = true;
          break;
        }
      }
      if (clipped) continue;
    }
    found = true;
    break;
  }
  if (!found) return false;
  if (!arg.measure) return true;
  if (state?.visibleAt != null) {
    const end = performance.now();
    return { ms: end - start, start, end };
  }
  if (state !== undefined) state.visibleAt = performance.now();
  return false;
}

export interface ShownOptions {
  timeout?: number;
  /** Where a failure screenshot is written. */
  screenshot?: string;
  /** Require the text to be on screen, clipped in, opaque and not inside an `sr-only` element. */
  onscreen?: boolean;
  /** Only text inside an element matching this selector counts, such as a sent message and not the box it was typed in. */
  within?: string;
}

interface ShownRequest extends ShownOptions {
  measure?: boolean;
  start?: number;
  fromEvent?: boolean;
}

async function waitForShown(page: Page, text: string, options: ShownRequest): Promise<unknown> {
  try {
    const handle = await page.waitForFunction(
      textNodeShown,
      {
        wanted: text,
        onscreen: options.onscreen ?? false,
        measure: options.measure ?? false,
        start: options.start ?? 0,
        fromEvent: options.fromEvent ?? false,
        within: options.within ?? null,
      },
      { polling: "raf", timeout: options.timeout ?? 30_000 },
    );
    return await handle.jsonValue();
  } catch (error: unknown) {
    const picture = options.screenshot ?? join(tmpdir(), "m4code-bench-failed.png");
    try {
      await page.screenshot({ path: picture });
    } catch {
      // The page may already be closed or crashed; the original error is the one to report.
    }
    console.error(`waiting for "${text}" at ${page.url()}, screenshot in ${picture}`);
    throw error;
  }
}

/** Waits until `text` is visible on the page, polling on animation frames rather than Playwright's backoff. */
export async function shown(page: Page, text: string, options: ShownOptions = {}): Promise<void> {
  await waitForShown(page, text, options);
}

export interface MeasuredShown {
  ms: number;
  start: number;
  end: number;
}

/**
 * Like `shown`, but returns the time from the input event's timestamp (armed in the page as `__bench.start`, or
 * `start`) to the first animation frame after the text was first rendered visible.
 */
export async function measureShown(
  page: Page,
  text: string,
  options: ShownOptions & { start?: number; fromEvent?: boolean },
): Promise<MeasuredShown> {
  return (await waitForShown(page, text, { ...options, measure: true, start: options.start ?? 0 })) as MeasuredShown;
}
