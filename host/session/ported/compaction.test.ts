import { Effect } from "effect";
import { afterEach, beforeAll, expect, it } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import { adapterOf } from "../../harness/registry.ts";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "../bench.ts";

const benches: ReturnType<typeof makeBench>[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
const bench = (harness: Harness = "claude") => {
  const b = makeBench(testAdapter(harness, {}, adapterOf(harness).protocol));
  benches.push(b);
  return b;
};
afterEach(async () => {
  for (const b of benches.splice(0)) await b.close();
});
const notices = (b: ReturnType<typeof bench>, id: string) =>
  b.entries(id).flatMap((entry) => ("Notice" in entry ? [entry.Notice] : []));

// session.rs:4605: native progress ends in a notice and does not eat the following reply.
it("native compaction shows progress, retains replies and explains errors", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "keep going");
  await b.settle();
  b.agent.update({ sessionUpdate: "_m4code/compacting" });
  await b.settle();
  expect((await Effect.runPromise(b.session(t.id).snapshot))?.entries.at(-1)).toMatchObject({
    Notice: { event: { active: true } },
  });
  b.agent.update({ sessionUpdate: "_m4code/compacted" });
  b.agent.says("done");
  b.agent.update({ sessionUpdate: "_m4code/compacting" });
  b.agent.update({ sessionUpdate: "_m4code/compacted", error: "Conversation too long." });
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.entries(t.id)).toContainEqual({ Agent: "done" });
  expect(notices(b, t.id)).toContainEqual(
    expect.objectContaining({ text: "Context compaction failed: Conversation too long.", error: true }),
  );
});

// session.rs:4624: Codex compact tools are progress notices, not ordinary tool entries.
it("Codex compact tool calls become one notice", async () => {
  const b = bench("codex");
  const t = b.add({ harness: "codex" });
  b.send(t.id, "keep going");
  await b.settle();
  b.agent.update({
    sessionUpdate: "tool_call",
    toolCallId: "c",
    title: "Compact conversation",
    kind: "think",
    status: "in_progress",
  });
  b.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed" });
  b.agent.says("done");
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(notices(b, t.id)).toMatchObject([{ text: "Context compacted.", error: false }]);
  expect(b.entries(t.id)).toContainEqual({ Agent: "done" });
  expect(b.entries(t.id).some((entry) => "Tool" in entry && entry.Tool.id === "c")).toBe(false);
});

// session.rs:4639: an unfinished native compaction is a failure, even if the turn was cancelled.
it("turn cancellation fails unfinished native compaction", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "keep going");
  await b.settle();
  b.agent.update({ sessionUpdate: "_m4code/compacting" });
  b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
  await b.settle();
  expect(notices(b, t.id)).toMatchObject([
    { text: "Context compaction failed: the turn ended before it finished.", error: true },
    { text: "Stopped." },
  ]);
});

// session.rs:4672: both standard ACP and OpenCode compaction failures carry their reason.
it.each([
  { sessionUpdate: "compaction_update", status: "failed", error: "Too little history" },
  {
    sessionUpdate: "session_info_update",
    _meta: { "opencode/compaction": { status: "failed", error: { message: "Too little history" } } },
  },
])("compact command surfaces failure: %j", async (update) => {
  const b = bench("opencode");
  const t = b.add({ harness: "opencode" });
  b.session(t.id).send({ type: "compact" });
  await b.settle();
  b.agent.update(update);
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(notices(b, t.id)).toMatchObject([{ text: "Context compaction failed: Too little history", error: true }]);
});

// session.rs:4689: compaction is one notice, without checkpoints or leaked summary text.
it.each<Harness>(["claude", "codex", "opencode", "antigravity", "vibe"])(
  "manual compaction stays one notice for %s",
  async (harness) => {
    const b = bench(harness);
    const t = b.add({ harness });
    b.session(t.id).send({ type: "compact" });
    await b.settle();
    expect(b.db.checkpoints(t.id)).toEqual([]);
    b.agent.says("summary");
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(notices(b, t.id)).toMatchObject([{ text: "Context compacted.", error: false, event: { active: false } }]);
    expect(b.entries(t.id).some((entry) => "Agent" in entry)).toBe(false);
  },
);

// session.rs:4651: ACP failures, native errors and cancellation explain why compaction failed.
it.each(["native", "rpc", "cancelled"] as const)("compaction failure reason: %s", async (kind) => {
  const b = bench();
  const t = b.add();
  b.session(t.id).send({ type: "compact" });
  await b.settle();
  if (kind === "native") b.agent.update({ sessionUpdate: "_m4code/compacted", error: "Not enough messages to compact." });
  if (kind === "rpc") b.agent.prompts[0]?.refuse("Connection reset.");
  else b.agent.prompts[0]?.answer({ stopReason: kind === "cancelled" ? "cancelled" : "end_turn" });
  await b.settle();
  const reason = kind === "native" ? "Not enough messages to compact." : kind === "rpc" ? "Connection reset." : "it was stopped.";
  expect(notices(b, t.id)).toContainEqual(expect.objectContaining({ text: `Context compaction failed: ${reason}`, error: true }));
});
