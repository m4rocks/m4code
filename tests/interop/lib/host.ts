// Starting, restarting and ending the old and new hosts beside each other for the interop suite.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, onTestFinished } from "vite-plus/test";

import { Client, PROTOCOL, type Json } from "../../contract/lib/client.ts";
import { hostEnv, makeFolders } from "../../contract/lib/env.ts";
import { eventually, freePort, git, remove, tempDir } from "../../contract/lib/host.ts";
import { CONFIGURED, RUST_FAKE_AGENT, RUST_HOST } from "./env.ts";

const MAIN = resolve(import.meta.dirname, "../../../host/main.ts");
const WINDOWS = process.platform === "win32";

export type HostKind = "old" | "new";

export interface HostOptions {
  /** Extra environment for the host process. */
  readonly env?: Record<string, string>;
  /** Reuse an existing data folder (for restarting a host on the same folder). */
  readonly folders?: HostFolders;
  readonly name?: string;
}

export type HostFolders = ReturnType<typeof makeFolders>;

const cleanups = new Set<() => Promise<void>>();
afterAll(async () => {
  for (const cleanup of [...cleanups].reverse()) await cleanup();
});

/** A database seeded by the new store's migrations with only the two test settings, so no host touches the tailnet. */
let template: Promise<Buffer> | undefined;
function templateDb(): Promise<Buffer> {
  template ??= (async () => {
    const root = tempDir("m4code-interop-tpl-");
    try {
      const data = join(root, "data");
      const dbModule = "file:///" + resolve(import.meta.dirname, "../../../host/store/db.ts").replaceAll("\\", "/");
      const code =
        `import { Db } from ${JSON.stringify(dbModule)};` +
        `const db = Db.open(${JSON.stringify(join(data, "state.sqlite"))});` +
        `db.setSetting("environment", "settings", { tailscale_serve: false, wake_lock: false });` +
        `db.close();`;
      const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
      });
      if (seeded.status !== 0) throw new Error(`could not seed the interop template: ${seeded.stderr}`);
      return readFileSync(join(data, "state.sqlite"));
    } finally {
      remove(root);
    }
  })();
  return template;
}

/** A port no host may use: 8734 and 8735 belong to the user's own m4code. */
export async function interopPort(): Promise<number> {
  for (;;) {
    const port = await freePort();
    if (port !== 8734 && port !== 8735) return port;
  }
}

/** Ends a process and all of its children, so a test leaves no fake agent or probe behind. */
function killTree(proc: ChildProcess): Promise<void> {
  const pid = proc.pid;
  if (pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  if (!WINDOWS) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      proc.kill("SIGKILL");
    }
    return Promise.resolve();
  }
  return new Promise((done) => {
    const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
    const finish = () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      done();
    };
    killer.once("error", finish);
    killer.once("close", finish);
  });
}

export class InteropHost {
  readonly kind: HostKind;
  readonly folders: HostFolders;
  readonly name: string;
  proc: ChildProcess | undefined;
  address = "";
  token = "";
  private clients: Client[] = [];
  private options: HostOptions;

  private constructor(kind: HostKind, folders: HostFolders, options: HostOptions) {
    this.kind = kind;
    this.folders = folders;
    this.name = options.name ?? (kind === "old" ? "old-desktop" : "new-desktop");
    this.options = options;
  }

  /** Starts a host. A fresh folder gets the template store and an initial git commit in its work folder. */
  static async start(kind: HostKind, options: HostOptions = {}): Promise<InteropHost> {
    const folders = options.folders ?? makeFolders(tempDir(`m4code-interop-${kind}-`));
    const host = new InteropHost(kind, folders, options);
    if (options.folders === undefined) {
      git(folders.work, "init", "-q", "-b", "main");
      git(folders.work, "commit", "-q", "--allow-empty", "-m", "start");
      writeFileSync(join(folders.data, "state.sqlite"), await templateDb());
    }
    const dispose = async () => {
      if (!cleanups.delete(dispose)) return;
      await host.stop();
      remove(folders.root);
    };
    cleanups.add(dispose);
    try {
      onTestFinished(dispose);
    } catch {
      // Called from a hook with no running test; afterAll removes it.
    }
    await host.boot();
    return host;
  }

  get http(): string {
    return `http://${this.address}`;
  }

  get work(): string {
    return this.folders.work;
  }

  get data(): string {
    return this.folders.data;
  }

  get program(): [string, string[]] {
    if (this.kind === "old") return [RUST_HOST, []];
    return [process.execPath, [MAIN]];
  }

  async boot(extra: Record<string, string> = {}): Promise<this> {
    const [program, before] = [this.program[0], this.program[1]];
    const port = await interopPort();
    const env = hostEnv(this.folders, {
      M4CODE_ACP_SERVER: RUST_FAKE_AGENT,
      M4CODE_HOST_NAME: this.name,
      ...this.options.env,
      ...extra,
    });
    // Contract hosts run with the fake agent named by the suite; interop always uses the old fake agent it was given.
    env["M4CODE_ACP_SERVER"] = RUST_FAKE_AGENT;
    const proc = spawn(program, [...before, "--host", "--port", String(port), "--data", this.data], {
      env,
      cwd: this.folders.root,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = proc;
    this.output = "";
    const read = (chunk: Buffer) => (this.output = (this.output + chunk).slice(-30_000));
    proc.stdout!.on("data", read);
    proc.stderr!.on("data", read);
    let failed: Error | undefined;
    proc.once("error", (error) => (failed = error));
    const advert = await eventually(
      `${this.kind} host ${this.name} to advertise itself`,
      () => {
        if (failed) throw failed;
        if (proc.exitCode !== null) throw new Error(`${this.kind} host exited (${proc.exitCode}) before listening: ${this.output}`);
        try {
          const found = this.advert();
          return found.pid === proc.pid && new URL(found.http).port === String(port) ? found : undefined;
        } catch {
          return undefined;
        }
      },
      40_000,
    );
    this.address = new URL(advert.http).host;
    this.token = advert.token;
    return this;
  }

  output = "";

  private advert(): { url: string; http: string; token: string; pid: number } {
    return JSON.parse(readFileSync(join(this.data, "host.json"), "utf8")) as {
      url: string;
      http: string;
      token: string;
      pid: number;
    };
  }

  async socket(token = this.token): Promise<Client> {
    const client = await new Client(`ws://${this.address}/ws?protocol=${PROTOCOL}&token=${token}`).open();
    this.clients.push(client);
    return client;
  }

  async connect(hello: Json = {}, token = this.token): Promise<Client & { welcome: Json }> {
    const client = await this.socket(token);
    const welcome = await client.hello(hello);
    return Object.assign(client, { welcome });
  }

  fetch(path: string, init: RequestInit & { token?: string | null } = {}) {
    const headers = new Headers(init.headers);
    if (init.token !== null) headers.set("authorization", `Bearer ${init.token ?? this.token}`);
    return fetch(this.http + path, { ...init, headers, signal: AbortSignal.timeout(30_000) });
  }

  /** Pairs a device through the HTTP route and gives its token and device id. */
  async pair(name = "phone", scopes: string[] = ["read", "write", "terminal", "orchestrate"]): Promise<{ token: string; id: string }> {
    const owner = await this.connect();
    const { code } = await owner.call("devices.pair");
    const response = await this.fetch("/pair", {
      method: "POST",
      token: null,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name }),
    });
    if (!response.ok) throw new Error(`pairing failed: ${response.status} ${await response.text()}`);
    const { token } = (await response.json()) as { token: string };
    const devices = await owner.call("devices.list");
    const id = devices.filter((d: Json) => d.name === name).at(-1).id as string;
    this.db((db) => db.prepare("UPDATE devices SET scopes = ? WHERE id = ?").run(scopes.join(","), id));
    await owner.close();
    return { token, id };
  }

  db<T>(work: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(this.data, "state.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      return work(db);
    } finally {
      db.close();
    }
  }

  prompts(): { session: string; process: number; prompt: string }[] {
    const path = join(this.folders.fake, "prompts.jsonl");
    if (!existsSync(path)) return [];
    const entries: { session: string; process: number; prompt: string }[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // A poll that lands mid-append sees a partial trailing line.
      }
    }
    return entries;
  }

  sent(text: string): number {
    return this.prompts().filter((entry) => entry.prompt.includes(text)).length;
  }

  /** Ends the host and its children, keeping the folder for a restart. */
  async stop(): Promise<void> {
    await Promise.all(this.clients.map((client) => client.close()));
    this.clients = [];
    if (this.proc) {
      await killTree(this.proc);
      this.proc = undefined;
    }
  }

  /** Ends the host hard, as a crash or a killed parent would, so its store is reopened from disk. */
  async kill(): Promise<void> {
    await this.stop();
  }
}

export { CONFIGURED, eventually };
