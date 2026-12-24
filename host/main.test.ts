/** The host as a real process, on a throwaway data folder and a free port. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { WebSocket } from "ws";

import { lock } from "./datadir.ts";
import { processRunning } from "./platform/process.ts";
import { Db } from "./store/db.ts";

const MAIN = join(import.meta.dirname, "main.ts");

const electron = ((): string | null => {
  try {
    const path: unknown = createRequire(import.meta.url)("electron");
    return typeof path === "string" && existsSync(path) ? path : null;
  } catch {
    return null;
  }
})();

/** Every process a test started or heard of, ended when it is done however it went. */
const spawned: ChildProcess[] = [];
const heardOf = new Set<number>();
const folders: string[] = [];

afterEach(async () => {
  for (const child of spawned.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  // Read again here, so a test that failed half way leaves none of the programs that outlive their parent.
  for (const folder of folders) for (const pid of pidsIn(folder)) heardOf.add(pid);
  for (const pid of heardOf) if (processRunning(pid)) process.kill(pid, "SIGKILL");
  heardOf.clear();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const until = async (what: () => boolean, timeout = 60_000): Promise<void> => {
  await expect.poll(what, { timeout, interval: 20 }).toBe(true);
};

interface Sandbox {
  readonly root: string;
  readonly data: string;
  readonly work: string;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * An agent that never answers, and starts a program of its own: a tree of two that only the host can end. On Windows the
 * program leaves the job and the console of its parent, so only ending the tree reaches it.
 */
const AGENT = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
writeFileSync(join(import.meta.dirname, "agent-" + process.pid + ".pids"), process.pid + " " + child.pid);
process.stdin.resume();
setInterval(() => {}, 1000);
`;

function sandbox(): Sandbox {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "m4code-main-")));
  folders.push(root);
  const [data, work, home] = [join(root, "data"), join(root, "work"), join(root, "home")];
  for (const folder of [data, work, home]) mkdirSync(folder);
  writeFileSync(join(root, "agent.mjs"), AGENT);
  // Nothing may touch this machine's tailnet or keep it awake.
  const db = Db.open(Db.path(data));
  db.setSetting("environment", "settings", { tailscale_serve: false, wake_lock: false });
  db.close();
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("M4CODE_")) env[name] = value;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, "local"),
    APPDATA: join(home, "roaming"),
    // Split on spaces, so `node` is found on the PATH and the script is named from the agent's folder.
    M4CODE_ACP_SERVER: `node ${join(root, "agent.mjs")}`,
  });
  return { root, data, work, env };
}

interface Running {
  readonly child: ChildProcess;
  readonly messages: Record<string, unknown>[];
  output: string;
  readonly message: (kind: string) => Promise<Record<string, unknown>>;
  readonly exit: Promise<number | null>;
}

function follow(child: ChildProcess): Running {
  spawned.push(child);
  const messages: Record<string, unknown>[] = [];
  const running: Running = {
    child,
    messages,
    output: "",
    exit: new Promise((resolve) => child.once("exit", (code) => resolve(code))),
    message: async (kind) => {
      await until(() => messages.some((found) => found["m4code"] === kind) || child.exitCode !== null);
      const found = messages.find((said) => said["m4code"] === kind);
      if (found === undefined) throw new Error(`no ${kind}: ${running.output}`);
      return found;
    },
  };
  createInterface({ input: child.stdout! }).on("line", (line) => {
    running.output += `${line}\n`;
    if (line.startsWith('{"m4code"')) messages.push(JSON.parse(line) as Record<string, unknown>);
  });
  child.stderr!.on("data", (chunk) => (running.output += String(chunk)));
  return running;
}

const hostArgs = (box: Sandbox, port: number, data = box.data) => ["--host", "--parent", "--port", String(port), "--data", data];

const startHost = (box: Sandbox, port: number, data = box.data, program = process.execPath): Running =>
  follow(
    spawn(program, [MAIN, ...hostArgs(box, port, data)], {
      env: program === process.execPath ? box.env : { ...box.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }),
  );

const advertOf = (box: Sandbox) =>
  JSON.parse(readFileSync(join(box.data, "host.json"), "utf8")) as { url: string; http: string; token: string; pid: number };

interface TerminalEvent {
  readonly type?: string;
  readonly id?: string;
  readonly data?: string;
}

interface Client {
  readonly call: (method: string, params?: unknown) => Promise<{ result?: unknown; error?: { message: string } }>;
  readonly events: TerminalEvent[];
}

async function connect(box: Sandbox): Promise<Client> {
  const { url, token } = advertOf(box);
  const socket = new WebSocket(`${url}?protocol=2&token=${token}`);
  const waiting = new Map<number, (reply: { result?: unknown; error?: { message: string } }) => void>();
  const events: TerminalEvent[] = [];
  socket.on("error", () => undefined);
  socket.on("message", (data) => {
    const message = JSON.parse((data as Buffer).toString("utf8")) as {
      id?: number;
      result?: unknown;
      error?: { message: string };
      params?: TerminalEvent;
    };
    if (message.params?.type === "terminal") events.push(message.params);
    if (message.id !== undefined) waiting.get(message.id)?.(message);
  });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  let next = 0;
  return {
    events,
    call: (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++next;
        waiting.set(id, resolve);
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      }),
  };
}

const pidsIn = (folder: string): number[] =>
  (existsSync(folder) ? readdirSync(folder) : [])
    .filter((name) => name.endsWith(".pids"))
    .flatMap((name) => readFileSync(join(folder, name), "utf8").split(" ").map(Number))
    .filter((pid) => pid > 0);

/** A session whose agent is running, and a terminal with a program in it: what has to be gone when the host is. */
async function busy(box: Sandbox, client: Client): Promise<number[]> {
  const created = await client.call("threads.create", {
    cwd: box.work,
    harness: "claude",
    prompt: "Say hello",
    attachments: [],
    side: false,
    worktree: false,
  });
  expect(created.error).toBeUndefined();
  const opened = await client.call("terminal.open", { cwd: box.work, cols: 80, rows: 24 });
  expect(opened.error).toBeUndefined();
  const terminalId = (opened.result as { id: string }).id;
  if (process.platform === "win32") {
    await until(
      () => client.events.some((event) => event.id === terminalId && event.data?.includes("\u001b[6n") === true),
      10_000,
    );
    await client.call("terminal.input", { id: terminalId, data: "\u001b[1;1R" });
  }
  writeFileSync(join(box.root, "typed.mjs"), `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
writeFileSync(${JSON.stringify(join(box.root, "typed.pids"))}, process.pid + " " + child.pid);
setInterval(() => {}, 1000);
`);
  await client.call("terminal.input", { id: terminalId, data: `node "${join(box.root, "typed.mjs")}"\r` });
  // The session's agent and its child, the model lookups' agents, and what was typed.
  await until(() => existsSync(join(box.root, "typed.pids")) && pidsIn(box.root).length >= 4, 60_000);
  const pids = pidsIn(box.root);
  for (const pid of pids) heardOf.add(pid);
  return pids;
}

/** Start m4code's tools as an agent's session does, and call one: it answers only through the running host. */
async function useTools(box: Sandbox, client: Client): Promise<void> {
  const hello = await client.call("host.hello", { protocolVersion: 2 });
  const [thread] = (hello.result as { threads: { id: string }[] }).threads;
  const helper = follow(
    spawn(process.execPath, [MAIN, "--mcp-title"], {
      env: { ...box.env, M4CODE_DATA_DIR: box.data, M4CODE_RECORD: thread!.id },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }),
  );
  const send = (message: object) => helper.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  send({ id: 2, method: "tools/call", params: { name: "search_sessions", arguments: { query: "hello" } } });
  await until(() => helper.output.includes('"id":2'), 20_000);
  const answer = helper.output.split("\n").find((line) => line.includes('"id":2'))!;
  expect(JSON.parse(answer)).toMatchObject({ result: { isError: false } });
  helper.child.stdin!.end();
  expect(await helper.exit).toBe(0);
}

/** No token is ever said or written down, apart from where a client reads it. */
const saysNo = (token: string, box: Sandbox, output: string): void => {
  expect(output).not.toContain(token);
  const logs = join(box.data, "logs");
  for (const name of readdirSync(logs)) expect(readFileSync(join(logs, name), "utf8")).not.toContain(token);
};

const programs: [string, string][] = [["node", process.execPath], ...(electron === null ? [] : [["electron", electron] as [string, string]])];

describe.each(programs)("the host under %s", (_name, program) => {
  test("starts, serves every area, and ends every process when its parent closes the pipe", async () => {
    const box = sandbox();
    const port = await freePort();
    const host = startHost(box, port, box.data, program);
    const ready = await host.message("ready");
    const advert = advertOf(box);
    expect(ready).toEqual({ m4code: "ready", url: `ws://127.0.0.1:${port}/ws`, http: `http://127.0.0.1:${port}`, pid: host.child.pid });
    expect(advert).toEqual({ url: ready["url"], http: ready["http"], token: expect.any(String), pid: host.child.pid });
    const described = await fetch(`${advert.http}/.well-known/m4code/host`);
    expect(await described.json()).toMatchObject({ protocolVersion: 2 });
    // Only a host of its own may be ended for an installer.
    const update = await fetch(`${advert.http}/desktop-update`, { method: "POST", headers: { authorization: `Bearer ${advert.token}` } });
    expect(update.status).toBe(404);

    const client = await connect(box);
    const hello = await client.call("host.hello", { protocolVersion: 2 });
    expect(hello.result).toMatchObject({ host: { address: advert.http }, threads: [] });
    const methods = [
      "projects.add", "settings.get", "devices.list", "push.unsubscribe", "peers.list", "replicas.list", "threads.get",
      "message.send", "queue.remove", "approval.respond", "question.respond", "usage.windows", "intelligence.session",
      "git.status", "files.list", "fs.browse", "worktrees.stored", "github.repo", "harness.config", "platform.editors",
      "skills.list", "terminal.resize", "lsp.stop",
    ];
    for (const method of methods) {
      const reply = await client.call(method);
      expect(`${method}: ${reply.error?.message ?? "answered"}`).not.toMatch(/Unknown method|not available yet|broke|went wrong/);
    }

    const pids = await busy(box, client);
    await useTools(box, client);
    host.child.stdin!.write('{"m4code":"prepareUpdate"}\n');
    expect(await host.message("update")).toEqual({ m4code: "update", error: expect.stringContaining("before updating") });

    const asked = Date.now();
    host.child.stdin!.end();
    expect(await host.exit).toBe(0);
    // By itself, not by the timer that forces the process out after 10 s. The time the process takes to disappear after
    // that is the machine's, and a starved one takes tens of seconds.
    expect(Date.now() - asked).toBeLessThan(60_000);
    expect(readFileSync(join(box.data, "logs", "host.ndjson"), "utf8")).not.toContain("did not end in time");
    await until(() => !pids.some(processRunning), 5_000);
    // The folder is free again, and the session says how it ended.
    const held = await Effect.runPromise(lock(box.data, 0));
    expect(held).not.toBeNull();
    held!.release();
    const db = Db.open(Db.path(box.data));
    expect(db.threads().map((thread) => thread.status)).toEqual(["stopped"]);
    db.close();
    saysNo(advert.token, box, host.output);
  }, 240_000);
});

test("the public descriptor names this machine as soon as the host is ready", async () => {
  const box = sandbox();
  const port = await freePort();
  const host = startHost(box, port);
  await host.message("ready");
  const { http } = advertOf(box);
  const described = (await (await fetch(`${http}/.well-known/m4code/host`)).json()) as { machine?: unknown };
  expect(described.machine).toMatch(/^(desktop|laptop)$/);
  host.child.stdin!.end();
  expect(await host.exit).toBe(0);
}, 180_000);

test("a later start serves the stored machine kind and detects again in the background", async () => {
  const box = sandbox();
  const port = await freePort();
  const stored = (): unknown => {
    const db = Db.open(Db.path(box.data));
    try {
      return db.setting("host", "machine");
    } finally {
      db.close();
    }
  };
  const first = startHost(box, port);
  await first.message("ready");
  await until(() => stored() === "desktop" || stored() === "laptop", 10_000);
  const actual = stored() as string;
  first.child.stdin!.end();
  expect(await first.exit).toBe(0);
  const planted = actual === "desktop" ? "laptop" : "desktop";
  const changed = Db.open(Db.path(box.data));
  changed.setSetting("host", "machine", planted);
  changed.close();
  const second = startHost(box, port);
  await second.message("ready");
  const { http } = advertOf(box);
  const early = (await (await fetch(`${http}/.well-known/m4code/host`)).json()) as { machine?: unknown };
  // Only Windows takes long enough to answer for the stored kind to be seen for certain.
  if (process.platform === "win32") expect(early.machine).toBe(planted);
  await until(
    () => stored() === actual,
    10_000,
  );
  expect(stored()).toBe(actual);
  second.child.stdin!.end();
  expect(await second.exit).toBe(0);
}, 180_000);

test("one host has a folder, and a taken port is a refusal rather than another port", async () => {
  const box = sandbox();
  const port = await freePort();
  const first = startHost(box, port);
  await first.message("ready");
  const { url, token } = advertOf(box);

  const second = startHost(box, await freePort());
  expect(await second.message("attach")).toEqual({ m4code: "attach", url });
  expect(await second.exit).toBe(1);
  expect(advertOf(box).pid).toBe(first.child.pid);

  const other = join(box.root, "other");
  mkdirSync(other);
  const db = Db.open(Db.path(other));
  db.setSetting("environment", "settings", { tailscale_serve: false, wake_lock: false });
  db.close();
  const third = startHost(box, port, other);
  expect(await third.message("error")).toMatchObject({ message: expect.stringContaining(`Could not listen on 127.0.0.1:${port}`) });
  expect(await third.exit).toBe(1);
  expect(existsSync(join(other, "host.json"))).toBe(false);

  first.child.stdin!.end();
  expect(await first.exit).toBe(0);
  saysNo(token, box, first.output);
}, 180_000);

test("a host of its own reads no stdin, and ends for the installer once nothing runs in it", async () => {
  const box = sandbox();
  const port = await freePort();
  // As a service starts it: nothing on stdin, which must not end it.
  const host = follow(
    spawn(process.execPath, [MAIN, "--host", "--port", String(port), "--data", box.data], { env: box.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }),
  );
  await until(() => host.output.includes("m4code host listening on"));
  await until(() => host.output.includes("Pair from another desktop"));
  expect(host.messages).toEqual([]);
  const { http, token } = advertOf(box);
  const refused = await fetch(`${http}/desktop-update`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: http } });
  expect(refused.status).toBe(403);
  const ended = await fetch(`${http}/desktop-update`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  expect(ended.status).toBe(204);
  expect(await host.exit).toBe(0);
  saysNo(token, box, host.output);
}, 180_000);

test("the read-only hook answers on its own", async () => {
  const box = sandbox();
  const hook = follow(spawn(process.execPath, [MAIN, "--acp", "--read-only-hook"], { env: box.env, stdio: "pipe" }));
  hook.child.stdin!.end(JSON.stringify({ toolCall: { name: "write_file" } }));
  expect(await hook.exit).toBe(0);
  expect(hook.output).toContain('"decision":"deny"');
}, 180_000);

test("a bad command line exits 2", async () => {
  const box = sandbox();
  const host = follow(spawn(process.execPath, [MAIN, "--host", "--parent", "--port", "70000", "--data", box.data], { env: box.env, stdio: "pipe" }));
  expect(await host.exit).toBe(2);
  expect(host.messages).toEqual([{ m4code: "error", message: "--port 70000 is not a port number" }]);
}, 180_000);

test("a parent that is killed still gets its host cleaned up", async () => {
  const box = sandbox();
  const port = await freePort();
  // The window app's part: it starts the host as its child and is then ended without a word. `detached`, or Windows
  // would end the host with it before the host could end anything.
  writeFileSync(
    join(box.root, "parent.mjs"),
    `import { spawn } from "node:child_process";
const host = spawn(process.execPath, ${JSON.stringify([MAIN, ...hostArgs(box, port)])}, {
  detached: process.platform === "win32",
  stdio: ["pipe", "pipe", "ignore"],
  windowsHide: true,
});
host.stdout.pipe(process.stdout);
setInterval(() => {}, 1000);
`,
  );
  const parent = follow(spawn(process.execPath, [join(box.root, "parent.mjs")], { env: box.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
  const ready = await parent.message("ready");
  const host = ready["pid"] as number;
  heardOf.add(host);
  const pids = await busy(box, await connect(box));
  parent.child.kill("SIGKILL");
  await until(() => !processRunning(host) && !pids.some(processRunning));
  const held = await Effect.runPromise(lock(box.data, 0));
  expect(held).not.toBeNull();
  held!.release();
  const db = Db.open(Db.path(box.data));
  // The host ended its own turns: nothing was left to recover.
  expect(db.threads().map((thread) => thread.status)).toEqual(["stopped"]);
  db.close();
}, 240_000);
