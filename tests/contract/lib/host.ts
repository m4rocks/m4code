// Starting, stopping and reaching one host under test.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { afterAll, onTestFinished } from "vite-plus/test";

import { Client, PROTOCOL, type Json } from "./client.ts";
import { type Folders, HOST, hostCommand, hostEnv, makeFolders } from "./env.ts";

/** Resolved, since the host answers with resolved paths and the temp folder is reached through a link on macOS. */
export function tempDir(prefix = "m4code-contract-"): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

export function remove(path: string) {
  rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}

export function git(cwd: string, ...args: string[]): string {
  const argv = ["-c", "core.autocrlf=false", "-c", "user.name=Contract", "-c", "user.email=contract@example.invalid", ...args];
  let last: unknown;
  // A busy machine can make a git write lose a transient lock (antivirus, indexing). Retry a couple of times, and
  // keep git's stderr in the failure so the reason is not just "Command failed".
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      last = error;
      if (attempt < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
    }
  }
  const raw = (last as { stderr?: unknown } | undefined)?.stderr;
  const stderr = typeof raw === "string" ? raw.trim() : Buffer.isBuffer(raw) ? raw.toString("utf8").trim() : "";
  throw new Error(`git ${args.join(" ")} in ${cwd} failed${stderr ? `: ${stderr}` : ""}`, { cause: last });
}

/** A folder that is under no home folder and no project: what the host's guard refuses. */
export function outsideDir(): string {
  const path = realpathSync.native(mkdtempSync(join(process.platform === "win32" ? process.env.PUBLIC! : "/tmp", "m4code-outside-")));
  folders.add(path);
  return path;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** Wait for a file-system or process state nothing announces. */
export async function eventually<T>(what: string, check: () => T | Promise<T>, timeout = 60_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = await check();
    if (found) return found as NonNullable<T>;
    if (Date.now() > deadline) throw new Error("never saw: " + what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export type Options = {
  /** Extra environment for the host. */
  env?: Record<string, string>;
  /** Extra command-line arguments after `--host --data <dir>`. */
  args?: string[];
  /** Keep the host's default `tailscale_serve`, which binds a tailnet listener where Tailscale runs. */
  tailnet?: boolean;
  /** Give the host a home folder. On Windows the reference then uses the real one: only read from it. */
  home?: boolean;
};

const cleanups = new Set<() => Promise<void>>();
/** Folders outside a host's own, which go once every host has let go of them. */
const folders = new Set<string>();
/** Every host and folder a test file made goes when it ends, also after a failure. */
afterAll(async () => {
  for (const cleanup of [...cleanups].reverse()) await cleanup();
  for (const path of folders) remove(path);
  folders.clear();
});

export class Host {
  folders: Folders;
  proc: ChildProcess | undefined;
  output = "";
  address = "";
  token = "";
  private clients: Client[] = [];
  private helpers: ChildProcess[] = [];
  private options: Options;

  private constructor(folders: Folders, options: Options) {
    this.folders = folders;
    this.options = options;
  }

  static async start(options: Options = {}): Promise<Host> {
    const folders = makeFolders(tempDir(), options.home);
    const host = new Host(folders, options);
    const dispose = async () => {
      if (!cleanups.delete(dispose)) return;
      await host.stop();
      remove(folders.root);
    };
    cleanups.add(dispose);
    // A host a test starts goes with that test, so no more than it and the file's own ever run at once. One started in
    // `beforeAll` (outside any test) stays until the file ends.
    try {
      onTestFinished(dispose);
    } catch {}
    git(folders.work, "init", "-q", "-b", "main");
    git(folders.work, "commit", "-q", "--allow-empty", "-m", "start");
    if (!options.tailnet) await seedSettings(folders);
    await host.boot();
    return host;
  }

  get work() {
    return this.folders.work;
  }
  get data() {
    return this.folders.data;
  }

  /** Start (or start again on the same data folder), and wait until it listens. */
  async boot(change: Options = {}): Promise<this> {
    this.options = { ...this.options, ...change };
    // A port found free can be taken, by any connection going out, before the host listens on it: look for another.
    for (let tries = 1; ; tries++) {
      try {
        return await this.launch();
      } catch (error) {
        if (tries === 5 || !this.pickedPort || !this.output.includes("EADDRINUSE")) throw error;
      }
    }
  }

  /** The port was found by `freePort`, not asked for by the test. */
  private pickedPort = false;

  private async launch(): Promise<this> {
    const [program, ...before] = hostCommand();
    const args = this.options.args ?? [];
    // The Node host is always told a port, a free one, unless the test says where it should listen.
    const placed = args.includes("--port") || args.includes("--bind") || this.options.env?.["M4CODE_HOST_PORT"] !== undefined;
    this.pickedPort = HOST === "node" && !placed;
    const port = this.pickedPort ? ["--port", String(await freePort())] : [];
    const proc = spawn(program, [...before, "--host", ...port, "--data", this.data, ...args], {
      env: hostEnv(this.folders, this.options.env),
      stdio: ["ignore", "pipe", "pipe"],
      cwd: this.folders.root,
    });
    this.proc = proc;
    this.output = "";
    const read = (chunk: Buffer) => (this.output = (this.output + chunk).slice(-20_000));
    proc.stdout!.on("data", read);
    proc.stderr!.on("data", read);
    let failed: Error | undefined;
    proc.once("error", (error) => (failed = error));
    let closed = false;
    proc.once("close", () => (closed = true));
    // A host is up once it has advertised itself: `host.json` naming this process (an older one is from before).
    const advert = await eventually("the host's host.json", async () => {
      if (failed) throw failed;
      if (proc.exitCode !== null) {
        // `exit` can come before the last of what it printed; wait for the streams to close so the reason is complete
        // and boot's retry on a taken port sees it.
        if (!closed) await Promise.race([once(proc, "close"), new Promise((resolve) => setTimeout(resolve, 1000))]);
        throw new Error(`the host exited (${proc.exitCode}) before listening: ${this.output}`);
      }
      try {
        const found = this.advert();
        return found.pid === proc.pid ? found : undefined;
      } catch {
        return undefined;
      }
    }, 90_000);
    this.address = new URL(advert.http).host;
    this.token = advert.token;
    return this;
  }

  advert(): { url: string; http: string; token: string; pid: number } {
    return JSON.parse(readFileSync(join(this.data, "host.json"), "utf8"));
  }

  get http() {
    return `http://${this.address}`;
  }

  wsUrl(token = this.token, protocol: number | string = PROTOCOL) {
    return `ws://${this.address}/ws?protocol=${protocol}&token=${token}`;
  }

  /** A socket that has said hello. */
  async connect(hello: Json = {}, token = this.token): Promise<Client & { welcome: Json }> {
    const client = await this.socket(token);
    const welcome = await client.hello(hello);
    return Object.assign(client, { welcome });
  }

  /** A socket that has not. */
  async socket(token = this.token): Promise<Client> {
    // A connect can fail or stall on a loaded runner: try again until the deadline.
    const deadline = Date.now() + 60_000;
    let client: Client | undefined;
    let last: unknown;
    await eventually("an open socket", async () => {
      try {
        client = await new Client(this.wsUrl(token)).open(Math.max(1_000, deadline - Date.now()));
      } catch (error) {
        last = error;
        if (Date.now() > deadline) throw last;
      }
      return client;
    }, 70_000);
    if (!client) throw last;
    this.clients.push(client);
    return client;
  }

  fetch(path: string, init: RequestInit & { token?: string | null } = {}) {
    const headers = new Headers(init.headers);
    if (init.token !== null) headers.set("authorization", `Bearer ${init.token ?? this.token}`);
    return fetch(this.http + path, { ...init, headers, signal: AbortSignal.timeout(90_000) });
  }

  /** Pair a new device and return its token and id. */
  async pair(name = "phone", scopes?: string[]): Promise<{ token: string; id: string }> {
    const owner = await this.connect();
    const { code } = await owner.call("devices.pair");
    const response = await this.fetch("/pair", { method: "POST", token: null, headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name }) });
    if (!response.ok) throw new Error(`pairing failed: ${response.status} ${await response.text()}`);
    const { token } = (await response.json()) as { token: string };
    const devices = await owner.call("devices.list");
    const id = devices.filter((d: Json) => d.name === name).at(-1).id as string;
    // Every pairing gets all the scopes a device can have; a narrower device exists only in the store.
    if (scopes) this.db((db) => db.prepare("UPDATE devices SET scopes = ? WHERE id = ?").run(scopes.join(","), id));
    await owner.close();
    return { token, id };
  }

  /** The host's store, read or written beside it (its own file on disk). */
  db<T>(work: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(this.data, "state.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      return work(db);
    } finally {
      db.close();
    }
  }

  /** One of the fake agent's JSON-lines logs, oldest first. */
  private log(name: string): { session: string; process: number; prompt: string }[] {
    const path = join(this.folders.fake, name);
    if (!existsSync(path)) return [];
    const lines = readFileSync(path, "utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    const entries: { session: string; process: number; prompt: string }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch (error) {
        // The agent appends one line at a time: a poll that lands mid-write sees a partial last line. A malformed
        // line anywhere else is real corruption and still fails.
        if (i === lines.length - 1) break;
        throw error;
      }
    }
    return entries;
  }

  /** The prompts the fake agent has received, oldest first. */
  prompts(): { session: string; process: number; prompt: string }[] {
    return this.log("prompts.jsonl");
  }

  sent(text: string): number {
    return this.prompts().filter((entry) => entry.prompt.includes(text)).length;
  }

  /** The messages the fake agent has accepted as steers, oldest first. */
  steers(): { session: string; process: number; prompt: string }[] {
    return this.log("steers.jsonl");
  }

  steered(text: string): number {
    return this.steers().filter((entry) => entry.prompt.includes(text)).length;
  }

  /** `m4code --mcp-title` as the agent of session `record` would run it, to call its tools. */
  mcp(record: string, env: Record<string, string> = {}) {
    const [program, ...before] = hostCommand();
    const proc = spawn(program, [...before, "--mcp-title"], {
      env: hostEnv(this.folders, { M4CODE_RECORD: record, M4CODE_SUBAGENT_TARGETS: "claude", ...env }),
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.helpers.push(proc);
    const lines = createInterface({ input: proc.stdout! });
    let id = 0;
    const call = async (method: string, params: Json) => {
      const response = once(lines, "line", { signal: AbortSignal.timeout(90_000) });
      proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      return JSON.parse((await response)[0] as string);
    };
    return {
      call,
      async tool(name: string, args: Json): Promise<{ text: string; isError: boolean }> {
        const { result } = await call("tools/call", { name, arguments: args });
        return { text: result.content[0].text, isError: !!result.isError };
      },
      // Keeping stdin open until here matters: end of input cancels what is outstanding.
      close: () => stopProcess(proc),
    };
  }

  async kill(): Promise<void> {
    if (this.proc) await stopProcess(this.proc, "SIGKILL");
  }

  async stop(): Promise<void> {
    await Promise.all(this.clients.map((client) => client.close()));
    this.clients = [];
    for (const helper of this.helpers) await stopProcess(helper);
    this.helpers = [];
    // Its agents and terminals are its children: they end with their pipes.
    await this.kill();
  }
}

export async function stopProcess(proc: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return;
  const exited = once(proc, "exit");
  proc.kill(signal);
  await exited;
}

let template: Promise<Buffer> | undefined;

/**
 * A store that differs from a fresh one only in `tailscale_serve: false`: a test host must not listen on the machine's
 * tailnet, or take a port a dev app uses. Made by the host under test itself, once per test file.
 */
async function seedSettings(folders: Folders): Promise<void> {
  template ??= (async () => {
    const scratch = makeFolders(tempDir());
    const host = new (Host as unknown as new (f: Folders, o: Options) => Host)(scratch, {});
    try {
      await host.boot();
      const client = await host.connect();
      await client.call("settings.set", { path: "tailscale_serve", value: false });
      await host.stop();
      const path = join(scratch.data, "state.sqlite");
      const db = new DatabaseSync(path);
      // All settings are one row. Keep it, holding the one choice, and drop this host's identity.
      db.exec("DELETE FROM settings_kv; INSERT INTO settings_kv VALUES ('environment', 'settings', '{\"tailscale_serve\":false}'); PRAGMA wal_checkpoint(TRUNCATE)");
      db.close();
      return readFileSync(path);
    } finally {
      await host.stop();
      remove(scratch.root);
    }
  })();
  writeFileSync(join(folders.data, "state.sqlite"), await template);
}
