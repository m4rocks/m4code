import { Effect } from "effect";
import { afterEach, beforeAll, expect, it } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import type { LiveSteering } from "../../harness/adapter.ts";
import { adapterOf } from "../../harness/registry.ts";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "../bench.ts";

const benches: ReturnType<typeof makeBench>[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
const bench = (mode: LiveSteering, harness: Harness = "antigravity") => {
  const b = makeBench(testAdapter(harness, {}, { ...adapterOf(harness).protocol, liveSteering: () => mode }));
  benches.push(b);
  return b;
};
afterEach(async () => {
  for (const b of benches.splice(0)) await b.close();
});

// session.rs:5291: deferred steering survives Stop, and promoting it twice sends it once.
it("stopped deferred steering remains queued and sends only once", async () => {
  const b = bench("followUp");
  const t = b.add({ harness: "antigravity" });
  b.send(t.id, "first");
  await b.settle();
  const next = b.send(t.id, "second", { steer: true });
  b.session(t.id).send({ type: "interrupt" });
  await b.settle();
  b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
  await b.settle();
  expect(b.db.queued(t.id)).toMatchObject([{ id: next.id, text: "second" }]);
  b.session(t.id).send({ type: "sendQueued", id: next.id });
  b.session(t.id).send({ type: "sendQueued", id: next.id });
  await b.settle();
  expect(b.db.queued(t.id)).toEqual([]);
  expect(b.entries(t.id).filter((entry) => "User" in entry && entry.User === "second")).toHaveLength(1);
});

// session.rs:5310: deferred steers preserve their order ahead of ordinary queued messages.
it("deferred steers wait in order without cancelling the prompt", async () => {
  const b = bench("followUp");
  const t = b.add({ harness: "antigravity" });
  b.send(t.id, "first");
  await b.settle();
  b.send(t.id, "later");
  b.send(t.id, "switch course", { steer: true });
  b.send(t.id, "second", { steer: true });
  await b.settle();
  expect(b.db.queued(t.id).map((m) => m.text)).toEqual(["switch course", "second", "later"]);
  expect(b.agent.cancels).toBe(0);
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.agent.promptText(1)).toBe("switch course");
});

// session.rs:5336: concurrent prompts supersede the old prompt, whose late result is ignored.
it("Antigravity concurrent steering ignores the old prompt result", async () => {
  const b = bench("prompt");
  const t = b.add({ harness: "antigravity" });
  b.send(t.id, "first");
  await b.settle();
  b.send(t.id, "switch course", { steer: true });
  await b.settle();
  expect(b.agent.prompts).toHaveLength(2);
  expect(b.agent.cancels).toBe(0);
  b.agent.prompts[0]?.refuse("stale failure");
  await b.settle();
  expect(b.status(t.id)).toBe("working");
  b.agent.prompts[1]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.status(t.id)).toBe("idle");
});

// session.rs:5413,5443: interrupt-restart is not a user stop, even when cancellation is an RPC error.
it.each([false, true])("interrupt restart accepts cancellation error=%s", async (failure) => {
  const b = bench("interruptRestart", "opencode");
  const t = b.add({ harness: "opencode" });
  b.send(t.id, "first");
  await b.settle();
  b.send(t.id, "change direction", { steer: true });
  await b.settle();
  expect(b.agent.cancels).toBe(1);
  if (failure) b.agent.prompts[0]?.refuse("Request cancelled");
  else b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
  await b.settle();
  expect(b.agent.promptText(1)).toBe("change direction");
  expect(b.status(t.id)).toBe("working");
  const entries = (await Effect.runPromise(b.session(t.id).snapshot))?.entries ?? [];
  expect(entries.some((entry) => "Notice" in entry && (entry.Notice.text === "Stopped." || entry.Notice.error))).toBe(false);
});

// session.rs:4956: a rewound turn's late failure cannot fail its replacement session.
it("a rewound turn cannot fail the thread it left", async () => {
  const b = bench("sessionSteering", "claude");
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  const old = b.agent;
  b.session(t.id).send({ type: "truncate", length: 0 });
  await b.settle();
  b.send(t.id, "replacement");
  await b.settle();
  old.prompts[0]?.refuse("old failure");
  await b.settle();
  expect(b.status(t.id)).toBe("working");
  expect(b.entries(t.id)).not.toContainEqual({ User: "first" });
});

// session.rs:5195: unprompted work settles only after sixty seconds of silence.
it("Claude unprompted work waits for silence", async () => {
  const b = bench("sessionSteering", "claude");
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  b.agent.says("resumed");
  await b.settle();
  expect(b.status(t.id)).toBe("working");
  await b.pass(59_000);
  b.agent.update({ sessionUpdate: "usage_update", cost: { amount: 1, currency: "USD" } });
  await b.settle();
  await b.pass(2_999);
  expect(b.status(t.id)).toBe("working");
  await b.pass(1);
  expect(b.status(t.id)).toBe("idle");
});

// session.rs:5211: activity extends the tool inactivity window, not a fixed wall-clock timeout.
it("Claude running tools time out only after thirty inactive minutes", async () => {
  const b = bench("sessionSteering", "claude");
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  b.agent.update({ sessionUpdate: "tool_call", toolCallId: "build", kind: "execute", status: "in_progress" });
  await b.settle();
  await b.pass(29 * 60_000);
  b.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "build", status: "in_progress" });
  await b.settle();
  await b.pass(60_000);
  expect(b.status(t.id)).toBe("working");
  await b.pass(29 * 60_000 - 1);
  expect(b.status(t.id)).toBe("working");
  await b.pass(1);
  expect(b.status(t.id)).toBe("idle");
});

// session.rs:5237,5260: steering outranks a hold, including a tool moved into the background.
it.each([false, true])("a steer outranks background hold, already holding=%s", async (holding) => {
  const b = bench("followUp");
  const t = b.add({ harness: "antigravity" });
  b.send(t.id, "run the tests");
  await b.settle();
  b.agent.update({
    sessionUpdate: "tool_call",
    toolCallId: "gut",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "godot -s gut_cmdln.gd" },
  });
  if (holding) {
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
  }
  b.send(t.id, "after phase b ask for a review", { steer: true });
  await b.settle();
  if (!holding) b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.agent.promptText(1)).toBe("after phase b ask for a review");
  expect(b.db.queued(t.id)).toEqual([]);
});

// session.rs:5560: a warning about spending ahead of the clock never disturbs the turn, and is only counted as given
// once the agent has it.
const MINUTE = 60_000;
/** An agent on `mode` in a running turn, with a five-hour window 20% passed and 42% used. */
async function ahead(mode: LiveSteering, parentId: string | null = null) {
  const b = bench(mode, "claude");
  Object.assign(b.host.usage, {
    paceWindows: () => [
      { id: "five_hour", label: "5-hour", usedPct: 42, resetsAt: 240 * MINUTE, durationMins: 300, checkedAt: 0 },
    ],
    peers: () => [{ harnessKey: "codex", harnessName: "Codex", summary: "5-hour: 8% used", hasHeadroom: true, knownUsage: true }],
  });
  const t = b.add({ parentId });
  // Turned on only after the first prompt, which would otherwise carry the warning itself.
  b.settings.notify_model_on_limit = false;
  b.send(t.id, "go");
  await b.settle();
  b.settings.notify_model_on_limit = true;
  const notices = () =>
    b.entries(t.id).filter((entry) => "Notice" in entry && entry.Notice.text.includes("Usage pacing is ahead"));
  return { b, t, notices };
}

/** Ends the running turn and sends another message; answers that prompt's text. */
async function nextPrompt(b: ReturnType<typeof bench>, id: string): Promise<string> {
  const number = b.agent.prompts.length;
  b.agent.prompts.at(-1)?.answer({ stopReason: "end_turn" });
  await b.settle();
  b.send(id, "next step");
  await b.settle();
  return b.agent.promptText(number);
}

it("usage pace is steered in with a notice on the timeline and the other agents' headroom", async () => {
  const { b, t, notices } = await ahead("sessionSteering");
  await b.pass(MINUTE);
  const words = JSON.stringify(b.agent.steers[0]?.params);
  expect(words).toContain("[m4code usage notice]");
  expect(words).toContain("ahead of pace");
  expect(words).toContain("Codex (`codex`) [headroom]:");
  expect(words).toContain("spawn_subagent");
  b.agent.steers[0]?.answer({ outcome: "injected" });
  await b.settle();
  await b.pass(250);
  expect(notices()).toHaveLength(1);
  expect(b.entries(t.id).filter((entry) => "User" in entry)).toEqual([{ User: "go" }]);
  expect(await nextPrompt(b, t.id)).not.toContain("ahead of pace");
});

it("a refused pace warning is worked out again for the next prompt, with the settings of then", async () => {
  const { b, t, notices } = await ahead("sessionSteering");
  await b.pass(MINUTE);
  b.agent.steers[0]?.answer({ outcome: "promptRequired" });
  await b.settle();
  await b.pass(250);
  expect(notices()).toEqual([]);
  b.settings.notify_model_on_limit = false;
  expect(await nextPrompt(b, t.id)).toBe("next step");
  b.settings.notify_model_on_limit = true;
  expect(await nextPrompt(b, t.id)).toContain("ahead of pace");
  await b.pass(250);
  expect(notices()).toHaveLength(1);
});

it("a pace warning never restarts a turn on an agent that only takes prompts", async () => {
  const { b, notices } = await ahead("interruptRestart");
  await b.pass(MINUTE);
  await b.pass(250);
  expect([b.agent.prompts.length, b.agent.steers.length, b.agent.cancels]).toEqual([1, 0, 0]);
  expect(notices()).toEqual([]);
});

it("subagents are never warned about pace", async () => {
  const { b } = await ahead("sessionSteering", "parent");
  await b.pass(MINUTE);
  expect(b.agent.steers).toEqual([]);
});

// session.rs:5336: while a permission prompt is pending, a steer waits for it instead of sending a concurrent prompt.
it("Antigravity defers a steer while a permission is pending, and sends it once the answer arrives", async () => {
  const b = bench("prompt");
  const t = b.add({ harness: "antigravity" });
  b.send(t.id, "first");
  await b.settle();
  b.agent.emit({
    type: "permission",
    id: 99,
    params: {
      sessionId: "s1",
      toolCall: { title: "Edit a file", kind: "edit" },
      options: [{ optionId: "opt-allow_once", kind: "allow_once", name: "Allow once" }],
    },
  });
  await b.settle();
  b.send(t.id, "wait for approval", { steer: true });
  await b.settle();
  expect(b.agent.prompts).toHaveLength(1);
  expect(b.db.queued(t.id).map((message) => message.text)).toEqual(["wait for approval"]);
  const pending = (await Effect.runPromise(b.session(t.id).snapshot))?.state.pending[0];
  expect(pending).toBeDefined();
  b.session(t.id).send({ type: "approve", requestId: pending!.id, optionId: "opt-allow_once" });
  await b.settle();
  expect(b.db.queued(t.id)).toEqual([]);
  expect(b.agent.prompts).toHaveLength(2);
  expect(b.agent.promptText(1)).toBe("wait for approval");
});
