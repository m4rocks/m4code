/** Agents that cancel a tool call they wait on too long (Vibe, after 60 s): long checks and questions for them. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, test, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { answer, pending, requestOf, side, type Side, started, WAIT } from "../bridge/test-side.ts";
import { vibe } from "../harness/vibe/adapter.ts";
import { isAvailable } from "../mcp/features.ts";
import { sessionInstructions } from "../mcp/instructions.ts";
import { createMcp } from "../mcp/launch.ts";
import { processRunning } from "../platform/process.ts";
import { closeTestHosts } from "../test-host.ts";
import { setClosed } from "../threads/end.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeTestHosts);

/** A session of an agent with `vibe`'s limit, its first turn over. */
async function limited(s: Side, rest: Partial<ThreadSummary> = {}) {
  // The test host's agents are stand-ins, so this one is given the limit.
  Object.assign(s.h.host.adapter("vibe"), { toolTimeoutMs: vibe.toolTimeoutMs });
  s.h.host.db.addProject(s.h.folder, "test", true);
  const { thread, agent } = await started(s.h, { harness: "vibe", permission: "full-access", ...rest });
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(s.h.host.db.thread(thread.id)!.status).toBe("idle"), WAIT);
  return { thread, agent };
}

/** A command that says it started (a line per run), then waits to be let go before it fails or passes, noisily. */
function slow(s: Side, exit: number) {
  const script = join(s.h.folder, "slow.cjs");
  const runs = join(s.h.folder, "runs");
  const go = join(s.h.folder, "go");
  writeFileSync(
    script,
    `const fs=require('fs');fs.appendFileSync(${JSON.stringify(runs)},process.pid+'\\n');` +
      `const t=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(go)}))return;clearInterval(t);` +
      `for(let i=0;i<4000;i++)console.log('compiling module '+i);` +
      (exit === 0 ? "" : "console.log('error TS2322: the actionable error');") +
      `process.exitCode=${exit}},20);`,
  );
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  return {
    args: {
      command: process.platform === "win32" ? `& ${quote(process.execPath)} ${quote(script)}; exit $LASTEXITCODE` : `"${process.execPath}" "${script}"`,
      timeout_seconds: 300,
    },
    pids: () => (existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n").map(Number) : []),
    finish: () => writeFileSync(go, ""),
  };
}

/** Makes the call and lets `seconds` pass on a fake clock once `ready`; the words it answered with by then, if any. */
const after = (s: Side, asking: ThreadSummary, args: unknown, ready: () => void, seconds: number) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const call = yield* s.bridge.handle(requestOf(asking, "run_check", args, 300)).pipe(Effect.forkScoped);
        yield* Effect.promise(() => vi.waitFor(ready, WAIT));
        yield* TestClock.adjust(`${seconds} seconds`);
        const words = yield* Effect.race(Fiber.join(call), Effect.as(Effect.promise(() => new Promise((done) => setTimeout(done, 300))), null));
        return words;
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

const results = (s: Side, id: string) =>
  s.h.host.db.entryOrigins(id).filter((origin) => origin?.kind === "check").length;
/** Every prompt any agent of the host was sent after the first of each session. */
const later = (s: Side) => s.h.agents.flatMap((agent) => agent.prompts.map((_, n) => agent.promptText(n))).filter((words) => words.includes("run_check"));
const settle = () => new Promise((done) => setTimeout(done, 600));

test("Vibe's limit is on its adapter", () => {
  expect(vibe.toolTimeoutMs).toBe(60_000);
});

test("a noisy 100 s failure: a handle within the limit, one completion with the error, none again after a reconnect", async () => {
  const s = await side(undefined, true);

  const { thread, agent } = await limited(s);
  const check = slow(s, 1);
  const handle = await after(s, thread, check.args, () => expect(check.pids()).toHaveLength(1), 46);
  expect(handle).toContain("don't poll");
  expect(agent.prompts).toHaveLength(1);
  await Effect.runPromise(Effect.sleep(0).pipe(Effect.andThen(TestClock.adjust("54 seconds")), Effect.provide(TestClock.layer())));
  check.finish();
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  const said = agent.promptText(1);
  expect(said).toContain("error TS2322: the actionable error");
  expect(said).toContain("FAILED (exit 1");
  expect(said.length).toBeLessThan(6_500);
  const log = join(s.h.host.data, "check-logs", readdirSync(join(s.h.host.data, "check-logs"))[0]!);
  expect(said.replaceAll("\\", "/")).toContain(log.replaceAll("\\", "/"));
  expect(readFileSync(log, "utf8")).toContain("compiling module 3999");
  agent.prompts[1]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(s.h.host.db.thread(thread.id)!.status).toBe("idle"), WAIT);
  // A new agent for the same session is told nothing again.
  expect(await Effect.runPromise(s.h.host.sessions.stop([thread.id], 5_000))).toBe(true);
  s.h.host.sessions.deliver(thread.id, { id: "again", text: "next", attachments: [], createdAt: 0 }, false);
  await vi.waitFor(() => expect(s.h.agents[1]?.prompts).toHaveLength(1), WAIT);
  expect(later(s)).toHaveLength(1);
  expect(results(s, thread.id)).toBe(1);
  expect(check.pids()).toHaveLength(1);
});

test("a short check answers inline, and an agent with no limit waits for a long one", async () => {
  const s = await side(undefined, true);
  const { thread } = await limited(s);
  expect(await s.tool(thread, "run_check", { command: "echo ok" })).toContain("PASSED (exit 0");
  const patient = await started(s.h, { harness: "claude", permission: "full-access" });
  const check = slow(s, 0);
  expect(await after(s, patient.thread, check.args, () => expect(check.pids()).toHaveLength(1), 100)).toBeNull();
  check.finish();
  await settle();
  expect(later(s)).toEqual([]);
  expect(results(s, thread.id) + results(s, patient.thread.id)).toBe(0);
});

test("a retry while it runs starts nothing, and success is delivered once", async () => {
  const s = await side(undefined, true);
  const { thread, agent } = await limited(s);
  const check = slow(s, 0);
  expect(await after(s, thread, check.args, () => expect(check.pids()).toHaveLength(1), 46)).toContain("don't poll");
  expect(await s.tool(thread, "run_check", check.args)).toContain("don't poll");
  check.finish();
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  await settle();
  expect(agent.promptText(1)).toContain("PASSED (exit 0");
  expect(check.pids()).toHaveLength(1);
  expect(later(s)).toHaveLength(1);
});

test("Stop cancels a background check: the command dies, a line says so and no turn starts", async () => {
  const s = await side(undefined, true);
  const { thread, agent } = await limited(s);
  const check = slow(s, 0);
  await after(s, thread, check.args, () => expect(check.pids()).toHaveLength(1), 46);
  s.h.host.sessions.tellRunning(thread.id, { type: "interrupt" });
  await vi.waitFor(() => expect(processRunning(check.pids()[0]!)).toBe(false), WAIT);
  await vi.waitFor(() => expect(JSON.stringify(s.h.host.db.entries(thread.id))).toContain("was cancelled"), WAIT);
  await settle();
  expect(agent.prompts).toHaveLength(1);
});

test("closing the session stops its check and nothing opens it again", async () => {
  const s = await side(undefined, true);
  const { thread } = await limited(s);
  const check = slow(s, 0);
  await after(s, thread, check.args, () => expect(check.pids()).toHaveLength(1), 46);
  expect(setClosed(s.h.host, thread.id, true)).toBeNull();
  await vi.waitFor(() => expect(processRunning(check.pids()[0]!)).toBe(false), WAIT);
  await settle();
  expect(s.h.host.sessions.running(thread.id)).toBeNull();
  expect(later(s)).toEqual([]);
});

test("an approval that outlasts the call stays open after the turn, and a refusal is the one result", async () => {
  const s = await side(undefined, true);
  const { thread, agent } = await limited(s, { permission: "auto" });
  s.h.host.sessions.deliver(thread.id, { id: "work", text: "check it", attachments: [], createdAt: 0 }, false);
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  const check = slow(s, 0);
  expect(await after(s, thread, check.args, () => expect(s.h.host.live.state(thread.id).pending).toHaveLength(1), 46)).toContain("don't poll");
  agent.prompts[1]!.answer({ stopReason: "end_turn" });
  await settle();
  const shown = await pending(s.h, thread.id);
  answer(s.h, thread.id, shown.id, "decline");
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(3), WAIT);
  expect(agent.promptText(2)).toContain("The user declined run_check");
  expect(check.pids()).toEqual([]);
  expect(results(s, thread.id)).toBe(1);
});

test("a worker is not sent a message: it calls again to wait for the same run", async () => {
  const s = await side(undefined, true);
  const { thread, agent } = await limited(s);
  s.h.host.db.updateThreadMeta(thread.id, (meta) => void (meta["mcpProfile"] = "subagent"));
  const check = slow(s, 0);
  expect(await after(s, thread, check.args, () => expect(check.pids()).toHaveLength(1), 46)).toContain("same arguments");
  const again = s.tool(thread, "run_check", check.args);
  check.finish();
  expect(await again).toContain("PASSED (exit 0");
  await settle();
  expect(check.pids()).toHaveLength(1);
  expect(agent.prompts).toHaveLength(1);
});

test("a Vibe session asks without waiting: one question, one answer, nothing sent before it", async () => {
  const s = await side(undefined, true);
  const { thread, agent } = await limited(s);
  const mcp = createMcp(s.h.host, { subagents: { targets: () => [] }, architecture: { hasMap: () => Effect.succeed(false) } });

  const offFor = (row: ThreadSummary) => Effect.runPromise(mcp.toolsOff({ thread: row, folder: s.h.folder } as never));
  const off = await offFor(thread);
  expect(isAvailable(off, "main", "ask_user", true)).toBe(false);
  expect(isAvailable(off, "main", "ask_user_async", true)).toBe(true);
  expect(sessionInstructions(off, "main", true, null)).not.toMatch(/ask_user(?!_async)/);
  const other = await offFor(s.h.add({ harness: "codex" }));
  expect(isAvailable(other, "main", "ask_user", true)).toBe(true);
  expect(sessionInstructions(other, "main", true, null)).toContain("ask_user waits for the answer");

  const said = await s.tool(thread, "ask_user_async", { question: "Which one?", options: ["Default", "Other"] });
  expect(said).toContain("don't act on a guessed choice");
  const shown = await pending(s.h, thread.id);
  await Effect.runPromise(TestClock.adjust("90 seconds").pipe(Effect.provide(TestClock.layer())));
  expect(s.h.host.live.state(thread.id).pending).toHaveLength(1);
  expect(agent.prompts).toHaveLength(1);
  answer(s.h, thread.id, shown.id, "Other");
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  await settle();
  expect(agent.promptText(1)).toContain("Other");
  expect(agent.prompts).toHaveLength(2);
  expect(s.h.host.live.state(thread.id).pending).toEqual([]);
});
