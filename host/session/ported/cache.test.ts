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
const compacting = async (b: ReturnType<typeof bench>, id: string) =>
  (await Effect.runPromise(b.session(id).snapshot))?.entries.some(
    (entry) => "Notice" in entry && entry.Notice.event?.active === true,
  );

// session.rs:4011: compaction uses fresh context, observes the threshold, and cannot loop.
it.each<Harness>(["claude", "codex", "opencode", "antigravity", "vibe"])(
  "fresh token threshold and no compaction loop: %s",
  async (harness) => {
    const b = bench(harness);
    b.settings.auto_compact_k = 70;
    const t = b.add({ harness });
    for (const [index, used] of [69_999, 70_000].entries()) {
      b.send(t.id, "continue");
      await b.settle();
      b.agent.update({ sessionUpdate: "usage_update", used, size: 1_000_000 });
      b.agent.prompts[index]?.answer({ stopReason: "end_turn", usage: { inputTokens: 1_000_000 } });
      await b.settle();
      expect(await compacting(b, t.id)).toBe(used === 70_000);
    }
    b.agent.update({ sessionUpdate: "usage_update", used: 72_000, size: 1_000_000 });
    b.agent.prompts[2]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(await compacting(b, t.id)).toBe(false);
    expect(b.status(t.id)).toBe("idle");
    b.send(t.id, "next");
    await b.settle();
    b.agent.prompts[3]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(b.agent.prompts).toHaveLength(4);
    expect(b.status(t.id)).toBe("idle");
  },
);

// session.rs:4036: disabled compaction and queued work both prevent automatic compaction.
it.each([false, true])("token compaction respects enabled=%s and queued work", async (enabled) => {
  const b = bench("antigravity");
  b.settings.auto_compact = enabled;
  const t = b.add({ harness: "antigravity" });
  b.send(t.id, "work");
  await b.settle();
  if (enabled) b.send(t.id, "queued");
  b.agent.update({ sessionUpdate: "usage_update", used: 232_005, size: 1_000_000 });
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(await compacting(b, t.id)).toBe(false);
  expect(b.status(t.id)).toBe(enabled ? "working" : "idle");
  if (enabled) expect(b.agent.promptText(1)).toBe("queued");
});

// session.rs:4230: snoozing does not prevent compaction in Codex's thirty-minute cache window.
it("snoozed Codex compacts thirty seconds before expiry and only once", async () => {
  const b = bench("codex");
  b.settings.auto_compact = false;
  const t = b.add({ harness: "codex" });
  b.send(t.id, "hello");
  await b.settle();
  b.agent.update({ sessionUpdate: "usage_update", used: 253_428, size: 475_000 });
  b.agent.prompts[0]?.answer({ stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: 80 } });
  await b.settle();
  b.db.setStamp(t.id, "snoozed", 86_400_000);
  await b.pass(1_769_999);
  expect(b.agent.prompts).toHaveLength(1);
  await b.pass(1);
  expect(await compacting(b, t.id)).toBe(true);
  expect(b.db.thread(t.id)?.snoozedUntil).toBe(86_400_000);
  b.agent.prompts[1]?.answer({ stopReason: "end_turn" });
  await b.settle();
  await b.pass(1_800_000);
  expect(b.agent.prompts).toHaveLength(2);
  expect(b.db.thread(t.id)?.snoozedUntil).toBe(86_400_000);
});

// session.rs:4254: small contexts and disabled settings never spend a turn compacting.
it.each([
  [false, 100_000],
  [true, 1],
] as const)("idle compaction enabled=%s tokens=%s", async (enabled, used) => {
  const b = bench("opencode");
  b.settings.auto_compact = false;
  b.settings.idle_compact = enabled;
  const t = b.add({ harness: "opencode" });
  b.send(t.id, "hello");
  await b.settle();
  b.agent.update({ sessionUpdate: "usage_update", used, size: 200_000 });
  b.agent.prompts[0]?.answer({ stopReason: "end_turn", usage: { cacheCreation: { ephemeral_5m_input_tokens: 1 } } });
  await b.settle();
  await b.pass(270_000);
  expect(b.agent.prompts).toHaveLength(1);
});

// session.rs:4254: idle compaction runs once, and only in the last thirty seconds of the five-minute cache window.
it("idle compaction runs once, and only in the last thirty seconds of the cache window", async () => {
  const b = bench("opencode");
  b.settings.auto_compact = false;
  b.settings.idle_compact = true;
  const t = b.add({ harness: "opencode" });
  b.send(t.id, "hello");
  await b.settle();
  b.agent.update({ sessionUpdate: "usage_update", used: 100_000, size: 200_000 });
  b.agent.prompts[0]?.answer({ stopReason: "end_turn", usage: { cacheCreation: { ephemeral_5m_input_tokens: 1 } } });
  await b.settle();
  await b.pass(269_999);
  expect(await compacting(b, t.id)).toBe(false);
  await b.pass(1);
  expect(await compacting(b, t.id)).toBe(true);
  b.agent.prompts[1]?.answer({ stopReason: "end_turn" });
  await b.settle();
  await b.pass(600_000);
  expect(b.agent.prompts).toHaveLength(2);
});

// session.rs:4571: finishing a delegated child never schedules idle compaction.
it("finished subagents are not compacted while idle", async () => {
  const b = bench("opencode");
  b.settings.auto_compact = false;
  const parent = b.add({ harness: "opencode" });
  const child = b.add({ harness: "opencode", parentId: parent.id });
  b.send(child.id, "review");
  await b.settle();
  b.agent.update({ sessionUpdate: "usage_update", used: 100_000, size: 200_000 });
  b.agent.prompts[0]?.answer({ stopReason: "end_turn", usage: { cacheCreation: { ephemeral_5m_input_tokens: 1 } } });
  await b.settle();
  await b.pass(270_000);
  expect(b.agent.prompts).toHaveLength(1);
});

// session.rs:4313: an unattended idle compaction cannot fail a successful user turn.
it("idle compaction usage refusal leaves the user turn idle", async () => {
  const b = bench("codex");
  b.settings.auto_compact = false;
  const t = b.add({ harness: "codex" });
  b.send(t.id, "hello");
  await b.settle();
  b.agent.update({ sessionUpdate: "usage_update", used: 100_000, size: 200_000 });
  b.agent.prompts[0]?.answer({ stopReason: "end_turn", usage: { inputTokens: 100 } });
  await b.settle();
  await b.pass(1_770_000);
  expect(b.agent.prompts).toHaveLength(2);
  b.agent.says("You've hit your usage limit. Your limit resets at 5pm.");
  b.agent.prompts[1]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.status(t.id)).toBe("idle");
  expect(b.entries(t.id)).toContainEqual(expect.objectContaining({ Notice: expect.objectContaining({ error: true }) }));
});

// session.rs:4287,4586: compact preserves known cache lifetime; read-only commands preserve its deadline.
it("compaction keeps a known cache lifetime, context reads pause it, and resets clear it", async () => {
  let deadline: number | null = null;
  const b = makeBench(testAdapter("claude", {}, adapterOf("claude").protocol), {
    setCacheDeadline: (_id, at) => {
      deadline = at;
    },
  });
  benches.push(b);
  const t = b.add();
  const hour = {
    inputTokens: 9_000,
    cachedReadTokens: 8_000,
    cachedWriteTokens: 900,
    cacheCreation: { ephemeral_1h_input_tokens: 900, ephemeral_5m_input_tokens: 0 },
  };
  const nothing = {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    cacheCreation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  };
  for (const [index, [text, usage, expected]] of (
    [
      ["/compact", nothing, null],
      ["hello", hour, 3_600_000],
      ["/compact", nothing, 3_600_000],
      ["/compact", undefined, 3_600_000],
      ["/context", { inputTokens: 0 }, 3_600_000],
      ["/clear", undefined, null],
      ["hello", { inputTokens: 9_000, cachedReadTokens: 0 }, null],
    ] as const
  ).entries()) {
    b.send(t.id, text);
    await b.settle();
    b.agent.prompts[index]?.answer({ stopReason: "end_turn", usage });
    await b.settle();
    expect(deadline, text).toBe(expected);
  }
});

// session.rs:3991: hidden worktree continuation refreshes cache even when token compaction is disabled.
it.each<Harness>(["claude", "codex", "opencode", "antigravity", "vibe"])(
  "hidden worktree continuation refreshes %s cache",
  async (harness) => {
    const b = bench(harness);
    b.settings.auto_compact = false;
    const t = b.add({ harness });
    b.send(t.id, "[m4code notice] Continue the task where you left off.");
    await b.settle();
    b.agent.update({ sessionUpdate: "usage_update", used: 232_005, size: 1_000_000 });
    b.agent.prompts[0]?.answer({ stopReason: "end_turn", usage: { cacheCreation: { ephemeral_5m_input_tokens: 100 } } });
    await b.settle();
    expect(b.entries(t.id).some((entry) => "User" in entry)).toBe(false);
    await b.pass(270_000);
    expect(await compacting(b, t.id)).toBe(true);
  },
);
