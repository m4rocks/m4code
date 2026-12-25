/** The long tool calls, other than `run_check`, of an agent that cancels one it waits on too long. */
import { Deferred, Effect, Exit } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { Checks } from "../checks/checks.ts";
import { makeBench, testAdapter, warmBench } from "../session/bench.ts";
import type { ReviewRequest } from "../session/ports.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { setClosed } from "../threads/end.ts";
import { backgroundCalls } from "./background.ts";
import { answer, pending, type Side, side, started, WAIT } from "./test-side.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeTestHosts);

/** The stand-in waits a second over the margin, so a handle comes after one. */
const SHORT = 16_000;
const settle = () => new Promise((done) => setTimeout(done, 600));

async function world(rest: Partial<ThreadSummary> = {}) {
  const s = await side(undefined, true);
  Object.assign(s.h.host.adapter("vibe"), { toolTimeoutMs: SHORT });
  s.h.host.db.addProject(s.h.folder, "demo", true);
  expect(s.h.host.settings.set([["claude_models", [{ id: "opus", name: "Opus" }]]], false)).toBe(null);
  await Effect.runPromise(s.h.host.harnesses.list);
  const { thread, agent } = await started(s.h, { harness: "vibe", permission: "full-access", ...rest });
  return { s, thread, agent };
}
const agentOf = async (s: Side, index: number) => {
  await vi.waitFor(() => expect(s.h.agents[index]?.prompts).toHaveLength(1), WAIT);
  return s.h.agents[index]!;
};
const rest = (s: Side, id: string) => vi.waitFor(() => expect(s.h.host.db.thread(id)!.status).toBe("idle"), WAIT);
const delivered = (s: Side, id: string) => s.h.host.db.entryOrigins(id).filter((origin) => origin?.kind === "check").length;

test("an advisor that takes long: a handle, no second advisor on a retry, one answer as a message", async () => {
  const { s, thread, agent } = await world();
  const args = { question: "Which way?" };
  expect(await s.tool(thread, "ask_advisor", args)).toContain("don't poll");
  expect(s.bridge.worksInBackground(thread.id)).toBe(true);
  expect(await s.tool(thread, "ask_advisor", args)).toContain("don't poll");
  const advisor = await agentOf(s, 1);
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await rest(s, thread.id);
  advisor.says("Take the second.");
  advisor.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  await settle();
  expect(agent.promptText(1)).toContain("Result of ask_advisor:\nTake the second.");
  expect(delivered(s, thread.id)).toBe(1);
  expect(s.h.agents).toHaveLength(2);
  expect(s.bridge.worksInBackground(thread.id)).toBe(false);
});

test("an agent with no limit waits for its advisor", async () => {
  const { s } = await world();
  const patient = (await started(s.h, { harness: "claude", permission: "full-access" })).thread;
  let answered = false;
  const call = s.tool(patient, "ask_advisor", { question: "Which way?" }).then((words) => ((answered = true), words));
  const advisor = await agentOf(s, 2);
  await new Promise((done) => setTimeout(done, 1_500));
  expect(answered).toBe(false);
  advisor.says("Either.");
  advisor.prompts[0]!.answer({ stopReason: "end_turn" });
  expect(await call).toBe("Either.");
});

test("Stop and closing end an advisor that goes on, and no turn starts", async () => {
  for (const end of ["stop", "close"] as const) {
    const { s, thread, agent } = await world();
    await s.tool(thread, "ask_advisor", { question: "Which way?" });
    const advisor = await agentOf(s, 1);
    agent.prompts[0]!.answer({ stopReason: "end_turn" });
    await rest(s, thread.id);
    if (end === "stop") s.h.host.sessions.tellRunning(thread.id, { type: "interrupt" });
    else expect(setClosed(s.h.host, thread.id, true)).toBeNull();
    await vi.waitFor(() => expect(advisor.terminated).toBe(true), WAIT);
    await settle();
    expect(agent.prompts).toHaveLength(1);
    expect(s.bridge.worksInBackground(thread.id)).toBe(false);
    if (end === "stop") expect(JSON.stringify(s.h.host.db.entries(thread.id))).toContain("The background ask_advisor was cancelled.");
  }
});

test("waiting for another session's reply goes on, the message sent once", async () => {
  const { s, thread, agent } = await world();
  const other = s.h.add({ harness: "claude", title: "Other" });
  const args = { id: other.id, message: "status?", wait: true };
  expect(await s.tool(thread, "send_session_message", args)).toContain("don't poll");
  expect(await s.tool(thread, "send_session_message", { wait: true, message: "status?", id: other.id })).toContain("don't poll");
  const target = await agentOf(s, 1);
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  target.says("All green.");
  target.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  await settle();
  expect(agent.promptText(1)).toContain("All green.");
  expect(target.prompts).toHaveLength(1);
  expect(delivered(s, thread.id)).toBe(1);
});

test("an approval of an action on another session stays open after the turn; allowing does it once", async () => {
  const { s, thread, agent } = await world({ permission: "read-only" });
  const args = { folder: "demo" };
  const sessions = () => s.h.host.db.threads().length;
  expect(await s.tool(thread, "start_code_session", args)).toContain("don't poll");
  expect(await s.tool(thread, "start_code_session", args)).toContain("don't poll");
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await settle();
  expect(s.h.host.live.state(thread.id).pending).toHaveLength(1);
  expect(sessions()).toBe(1);
  answer(s.h, thread.id, (await pending(s.h, thread.id)).id, "allow");
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  expect(agent.promptText(1)).toContain("Result of start_code_session:\nStarted");
  expect(sessions()).toBe(2);
});

test("an approval declined is the one result, and one stopped or dismissed wakes nobody", async () => {
  for (const end of ["decline", "stop", "dismiss"] as const) {
    const { s, thread, agent } = await world({ permission: "read-only" });
    await s.tool(thread, "start_code_session", { folder: "demo" });
    agent.prompts[0]!.answer({ stopReason: "end_turn" });
    await settle();
    const shown = await pending(s.h, thread.id);
    if (end === "stop") s.h.host.sessions.tellRunning(thread.id, { type: "interrupt" });
    else answer(s.h, thread.id, shown.id, end === "decline" ? "decline" : null);
    await vi.waitFor(() => expect(s.h.host.live.state(thread.id).pending).toEqual([]), WAIT);
    await settle();
    expect(s.h.host.db.threads()).toHaveLength(1);
    expect(agent.prompts).toHaveLength(end === "decline" ? 2 : 1);
    if (end === "decline") expect(agent.promptText(1)).toContain("The user declined");
  }
});

test("a wait for a subagent ends within the limit, and its report comes by itself, once", async () => {
  const { s, thread, agent } = await world();
  const spawned = await s.tool(thread, "spawn_subagent", { harness: "claude", prompt: "look" });
  const id = /Started subagent (\S+)/.exec(spawned)![1]!;
  const child = await agentOf(s, 1);
  const since = Date.now();
  expect(await s.tool(thread, "wait_subagent", { id, timeout_seconds: 240 })).toContain("still working");
  expect(Date.now() - since).toBeLessThan(10_000);
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  child.says("Found it.");
  child.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  await settle();
  expect(agent.promptText(1)).toContain("Found it.");
  expect(agent.prompts).toHaveLength(2);
});

test("no completion review starts while a call of the session goes on in the background", async () => {
  await warmBench();
  const runs: ReviewRequest[] = [];
  let working = true;
  const b = makeBench(testAdapter("claude"), {
    review: {
      on: () => true,
      rules: "",
      run: (request) => Effect.andThen(Effect.sync(() => void runs.push(request)), Effect.never),
    },
    workspace: {
      checkpoint: () => Effect.succeed("refs/test"),
      mainCheckout: (cwd) => Effect.succeed(cwd),
      isSameFolder: (a, b) => a === b,
      attachment: () => Effect.succeed(null),
      cancelChecks: () => undefined,
      worksInBackground: () => working,
    },
  });
  try {
    const thread = b.add();
    const turn = async () => {
      b.agent.says("done");
      b.agent.prompts.at(-1)!.answer({ stopReason: "end_turn" });
      await b.settle();
    };
    b.send(thread.id, "add the feature");
    await b.settle();
    await turn();
    expect(runs).toHaveLength(0);
    working = false;
    b.send(thread.id, "Result of run_check: ok", { origin: { kind: "check" } });
    await b.settle();
    await turn();
    expect(runs.map((run) => run.request)).toEqual(["add the feature"]);
  } finally {
    await b.close();
  }
});

test("Stop takes back the question of a message that was still to be allowed", async () => {
  const { s, thread, agent } = await world({ permission: "read-only" });
  const other = s.h.add({ harness: "claude", title: "Other" });
  await s.tool(thread, "send_session_message", { id: other.id, message: "go on" });
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await pending(s.h, thread.id);
  s.h.host.sessions.tellRunning(thread.id, { type: "interrupt" });
  await vi.waitFor(() => expect(s.h.host.live.state(thread.id).pending).toEqual([]), WAIT);
  await settle();
  expect(agent.prompts).toHaveLength(1);
  expect(s.h.agents).toHaveLength(1);
});

test("a callAgain job that finishes before the next poll returns its result without running twice", async () => {
  const h = await testHost();
  const calls = backgroundCalls(h.host, new Checks());
  try {
    let runs = 0;
    const gate = Deferred.makeUnsafe<void>();
    const invoke = () =>
      Effect.runPromise(
        calls.run(
          {
            session: "s1",
            id: `req-${runs}`,
            key: ["check", "lint"],
            label: "run_check",
            callAgain: "Still running; call again.",
            work: () =>
              Effect.gen(function* () {
                runs += 1;
                yield* Deferred.await(gate);
                return "PASSED (10 tests)";
              }),
          },
          20,
        ),
      );
    expect(await invoke()).toBe("Still running; call again.");
    // Finish the work completely before the caller polls again.
    Deferred.doneUnsafe(gate, Exit.void);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await invoke()).toBe("PASSED (10 tests)");
    expect(runs).toBe(1);
  } finally {
    await Effect.runPromise(calls.close);
  }
});
