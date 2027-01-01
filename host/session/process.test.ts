import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { tempDir } from "../git/test-repo.ts";
import { launch } from "../harness/acp/connection.ts";
import { testProgram } from "../platform/test-program.ts";
import { processRunning } from "../platform/process.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { queueStopped } from "./queue-state.ts";

const SCRIPT = `
const fs = require("node:fs");
const cp = require("node:child_process");
const path = require("node:path");
const mode = process.argv[2] || "option";
const dir = process.env.M4CODE_TEST_DIR;
const kid = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(path.join(dir, "pids.json"), JSON.stringify({ agent: process.pid, child: kid.pid }));
const mark = (name) => fs.writeFileSync(path.join(dir, name), "");
setInterval(() => {}, 1000);
let buf = "";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const modelSession = {
  sessionId: "s1",
  configOptions: [{
    id: "model", name: "Model", category: "model", currentValue: "old",
    options: [{ value: "old", name: "Old" }, { value: "new", name: "New" }],
  }],
};
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => mark("eof"));
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const at = buf.indexOf("\\n");
    if (at < 0) break;
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === undefined) {
      if (msg.method === "session/cancel") mark("cancel");
      continue;
    }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === "session/new") {
      if (mode === "start") continue;
      send({ jsonrpc: "2.0", id: msg.id, result: modelSession });
      mark("ready");
    } else if (msg.method === "session/load" || msg.method === "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, result: modelSession });
    } else if (msg.method === "session/set_config_option") {
      mark("option");
      if (mode === "option") continue;
      send({ jsonrpc: "2.0", id: msg.id, result: modelSession });
    } else if (msg.method === "session/prompt") {
      mark("prompt");
      fs.appendFileSync(path.join(dir, "prompts.log"), JSON.stringify(msg.params) + "\\n");
      if (mode === "cancel") continue;
      if (mode === "ended") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "_m4code/session_ended" } } });
        continue;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`;

afterEach(closeTestHosts);

const waitForFile = (path: string) => vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 20_000 });

async function started(mode: "start" | "option" | "cancel" | "ended" | "stubborn") {
  const folder = tempDir();
  const exe = testProgram(folder, "fake-agent", SCRIPT);
  const h = await testHost({
    adapters: { claude: { server: Effect.succeed({ program: exe, args: [mode] }) } },
    extensions: {
      launch: {
        connect: launch,
        block: () => Effect.succeed({ scratch: "/scratch", env: {}, wrap: (how) => Effect.succeed({ ...how, program: "block", args: [how.program, ...how.args] }) }),
        overrideServer: () => null,
        environment: () => Effect.succeed({ ...process.env, M4CODE_TEST_DIR: folder }),
        syncSkills: () => undefined,
        toolsOff: () => Effect.succeed([]),
        tools: () => Effect.succeed({ server: { command: "m4code", args: [], env: [], revision: "1" }, instructions: "" }),
        promptGuidance: () => "",
        subagentTargets: () => [],
      },
    },
  });
  const thread = h.add({ cwd: folder });
  const pids = () => JSON.parse(readFileSync(join(folder, "pids.json"), "utf8")) as { agent: number; child: number };
  return { h, folder, thread, pids };
}

async function closeAndWait(h: Awaited<ReturnType<typeof started>>["h"], id: string, pids: { agent: number; child: number }) {
  const began = performance.now();
  expect(await h.call(h.client(), "threads.triage", { id, action: "close" })).toBeNull();
  await vi.waitFor(() => expect(h.host.sessions.running(id)).toBeNull(), { timeout: 10_000 });
  expect([processRunning(pids.agent), processRunning(pids.child)]).toEqual([false, false]);
  expect(performance.now() - began).toBeLessThan(10_000);
}

test("closing a session ends an agent and its child process tree when the start hangs", async () => {
  const { h, folder, thread, pids } = await started("start");
  await h.call(h.client(), "message.send", { threadId: thread.id, text: "hello", attachments: [], steer: false });
  await waitForFile(join(folder, "pids.json"));
  const known = pids();
  expect([processRunning(known.agent), processRunning(known.child)]).toEqual([true, true]);
  await closeAndWait(h, thread.id, known);
}, 30_000);

test("closing a session ends an agent and its child process tree when an option change hangs", async () => {
  const { h, folder, thread, pids } = await started("option");
  await h.call(h.client(), "threads.warm", { id: thread.id });
  await waitForFile(join(folder, "ready"));
  const known = pids();
  expect(await h.call(h.client(), "threads.setOption", { id: thread.id, category: "model", value: "new" })).toBeNull();
  await waitForFile(join(folder, "option"));
  expect([processRunning(known.agent), processRunning(known.child)]).toEqual([true, true]);
  await closeAndWait(h, thread.id, known);
}, 30_000);

test("closing a session ends an agent and its child process tree when a cancel hangs", async () => {
  const { h, folder, thread, pids } = await started("cancel");
  await h.call(h.client(), "message.send", { threadId: thread.id, text: "hello", attachments: [], steer: false });
  await waitForFile(join(folder, "prompt"));
  const known = pids();
  await h.call(h.client(), "threads.interrupt", { id: thread.id });
  await waitForFile(join(folder, "cancel"));
  expect([processRunning(known.agent), processRunning(known.child)]).toEqual([true, true]);
  await closeAndWait(h, thread.id, known);
}, 30_000);

test("closing a session waits for the process tree when the agent was already terminating", async () => {
  const { h, folder, thread, pids } = await started("ended");
  await h.call(h.client(), "message.send", { threadId: thread.id, text: "hello", attachments: [], steer: false });
  await waitForFile(join(folder, "prompt"));
  // The agent reported its own end, so terminate() already started closing it; it ignores EOF and stays alive.
  await waitForFile(join(folder, "eof"));
  const known = pids();
  expect([processRunning(known.agent), processRunning(known.child)]).toEqual([true, true]);
  await closeAndWait(h, thread.id, known);
}, 30_000);

test("a message sent after closing while the agent is still stopping goes on", async () => {
  const { h, folder, thread, pids } = await started("stubborn");
  await h.call(h.client(), "threads.warm", { id: thread.id });
  await waitForFile(join(folder, "ready"));
  const known = pids();
  expect(await h.call(h.client(), "threads.triage", { id: thread.id, action: "close" })).toBeNull();
  // The closing agent ignores EOF, so the session is still stopping once its input has ended.
  await waitForFile(join(folder, "eof"));
  expect(h.host.sessions.running(thread.id)).not.toBeNull();
  await h.call(h.client(), "message.send", { threadId: thread.id, text: "after close", attachments: [], steer: false });
  const log = join(folder, "prompts.log");
  await vi.waitFor(() => expect(existsSync(log) && readFileSync(log, "utf8").includes("after close")).toBe(true), {
    timeout: 20_000,
  });
  await vi.waitFor(() => expect(processRunning(known.agent)).toBe(false), { timeout: 20_000 });
  expect(queueStopped(h.host.db, thread.id)).toBe(false);
  expect(h.host.db.queued(thread.id)).toEqual([]);
}, 30_000);
