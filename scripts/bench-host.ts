// node scripts/bench-host.ts <host executable or JSON command array> <runs> [--json]
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { hostEnv, makeFolders } from "../tests/contract/lib/env.ts";

const args = process.argv.slice(2);
const command: string[] = args[0]?.startsWith("[") ? JSON.parse(args[0]) : [args[0]];
const runs = Number(args[1]);
if (!command[0] || !Number.isInteger(runs) || runs < 1) throw new Error("Usage: node scripts/bench-host.ts <command or JSON array> <runs> [--json]");
const exec = promisify(execFile);

async function memory(pid: number): Promise<number> {
  if (process.platform === "win32") {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`]);
    const bytes = Number(stdout.trim());
    if (!Number.isFinite(bytes) || bytes <= 0) throw new Error(`Invalid working set for PID ${pid}: ${stdout}`);
    return bytes / 1024 / 1024;
  }
  if (process.platform === "darwin") {
    const { stdout } = await exec("ps", ["-o", "rss=", "-p", String(pid)]);
    const kb = Number(stdout.trim());
    if (!Number.isFinite(kb) || kb <= 0) throw new Error(`No working set for PID ${pid}: ${stdout}`);
    return kb / 1024;
  }
  if (process.platform === "linux") {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const kb = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]);
    if (!kb) throw new Error(`No working set for PID ${pid}`);
    return kb / 1024;
  }
  throw new Error(`Memory sampling is unsupported on ${process.platform}`);
}

async function port(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const value = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (value === 8734 || value === 8735) return port();
  return value;
}

async function stop(proc: ChildProcess): Promise<void> {
  if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, "exit");
  proc.kill("SIGKILL");
  await exited;
}

async function run(): Promise<Record<string, number>> {
  const root = mkdtempSync(join(tmpdir(), "m4code-bench-"));
  let proc: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  try {
    const folders = makeFolders(root);
    const chosen = await port();
    const start = performance.now();
    proc = spawn(command[0], [...command.slice(1), "--host", "--port", String(chosen), "--data", folders.data], {
      cwd: folders.root, env: hostEnv(folders), stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    proc.stdout!.on("data", (chunk) => { output = (output + chunk).slice(-4000); });
    proc.stderr!.on("data", (chunk) => { output = (output + chunk).slice(-4000); });
    let failed: Error | undefined;
    proc.on("error", (error) => { failed = error; });
    let advert: { pid: number; token: string; url: string } | undefined;
    const deadline = Date.now() + 30_000;
    while (!advert) {
      if (failed) throw failed;
      if (proc.exitCode !== null) throw new Error(`Host exited ${proc.exitCode}: ${output}`);
      if (Date.now() > deadline) throw new Error(`Host did not advertise: ${output}`);
      try {
        const found = JSON.parse(readFileSync(join(folders.data, "host.json"), "utf8"));
        if (found.pid === proc.pid && new URL(found.url).port === String(chosen)) advert = found;
      } catch { /* Wait for the complete advertisement. */ }
      if (!advert) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    ws = new WebSocket(`${advert.url}?protocol=2&token=${encodeURIComponent(advert.token)}`);
    await new Promise<void>((resolve, reject) => { ws!.onopen = () => resolve(); ws!.onerror = () => reject(new Error("WebSocket failed")); });
    const socket = ws;
    let next = 0;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    const events: { time: number; event: any }[] = [];
    socket.onmessage = (message) => {
      const data = JSON.parse(String(message.data));
      if (data.method === "event") events.push({ time: performance.now(), event: data.params });
      const waiter = pending.get(data.id);
      if (waiter) {
        pending.delete(data.id);
        if (data.error) waiter.reject(new Error(data.error.message));
        else waiter.resolve(data.result);
      }
    };
    const call = async (method: string, params: object = {}): Promise<any> => {
      const id = ++next;
      const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return Promise.race([reply, new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out: ${method}`)), 30_000).unref())]);
    };
    const hello = { clientKind: "desktop", deviceName: "benchmark", protocolVersion: 2 };
    await call("host.hello", hello);
    const startup = performance.now() - start;
    const idle = await memory(proc.pid!);
    let mark = performance.now();
    await call("host.hello", hello);
    const list = performance.now() - mark;
    const thread = await call("threads.create", { cwd: folders.work, harness: "claude", attachments: [], side: false, worktree: false });
    await call("threads.get", { id: thread.id });
    await call("message.send", { threadId: thread.id, text: "essay", attachments: [], steer: false });
    const until = Date.now() + 30_000;
    while (!events.some(({ event }, index) => event.type === "thread" && event.thread?.id === thread.id && event.thread.status === "idle" && events.slice(0, index).some((item) => JSON.stringify(item.event).includes("Sentence 400")))) {
      if (Date.now() > until) throw new Error("Timed out waiting for essay");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const loaded = await memory(proc.pid!);
    if (args.includes("--fail-after-load")) throw new Error("Deliberate failure after load");
    mark = performance.now();
    const detail = await call("threads.get", { id: thread.id });
    const open = performance.now() - mark;
    if (!JSON.stringify(detail.entries).includes("Sentence 400")) throw new Error("Long session is incomplete");
    const stream = events.filter(({ event }) => event.threadId === thread.id && (event.type === "append" || (event.type === "entry" && typeof event.entry?.Agent === "string")));
    if (stream.length < 2) throw new Error(`Not enough streamed events: ${stream.length}`);
    const seconds = (stream.at(-1)!.time - stream[0].time) / 1000;
    const bytes = detail.entries.reduce((sum: number, entry: { Agent?: unknown }) => sum + (typeof entry.Agent === "string" ? Buffer.byteLength(entry.Agent) : 0), 0);
    if (!bytes || seconds <= 0) throw new Error("Stream contained no measurable output");
    const maxGap = Math.max(...stream.slice(1).map((item, index) => item.time - stream[index].time));
    return { "startup ms": startup, "idle MiB": idle, "loaded MiB": loaded, "list ms": list, "open ms": open, "stream KiB/s": bytes / 1024 / seconds, "max gap ms": maxGap };
  } finally {
    ws?.close();
    if (proc) await stop(proc);
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    if (args.includes("--trace-cleanup")) console.error(`Cleaned PID ${proc?.pid ?? "none"} and ${root}`);
  }
}

const results: Record<string, number>[] = [];
for (let i = 0; i < runs; i++) results.push(await run());
const summary = Object.fromEntries(Object.keys(results[0]).map((key) => {
  const values = results.map((result) => result[key]).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  return [key, { median: Number(median.toFixed(2)), worst: Number((key === "stream KiB/s" ? values[0] : values.at(-1)!).toFixed(2)) }];
}));
if (args.includes("--json")) console.log(JSON.stringify({ runs: results, summary }, null, 2));
else console.table(summary);
