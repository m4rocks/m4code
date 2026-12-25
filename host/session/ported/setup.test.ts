import { Effect } from "effect";
import { afterEach, beforeAll, expect, it } from "vite-plus/test";

import { EMPTY_PLAN } from "../../harness/adapter.ts";
import { adapterOf } from "../../harness/registry.ts";
import { failsOnConfigErrors } from "../agent.ts";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "../bench.ts";
import { decideSteer, mergeMeta } from "../rules.ts";

const benches: ReturnType<typeof makeBench>[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
afterEach(async () => {
  for (const b of benches.splice(0)) await b.close();
});

// session.rs:3896: adapter metadata is recursively combined, never replaced wholesale.
it("session metadata keeps adapter fields beside instructions", async () => {
  const original = { claudeCode: { options: { persistSession: false } }, antigravity: { tier: true } };
  const instructions = { antigravity: { systemPrompt: { append: "Links." } } };
  expect(mergeMeta(original, instructions)).toEqual({
    claudeCode: { options: { persistSession: false } },
    antigravity: { tier: true, systemPrompt: { append: "Links." } },
  });
  expect(mergeMeta(null, instructions)).toEqual(instructions);
  const b = makeBench(
    testAdapter(
      "claude",
      { prepare: () => Effect.succeed({ ...EMPTY_PLAN, meta: original }) },
      { sessionMeta: () => instructions },
    ),
  );
  benches.push(b);
  const t = b.add();
  b.send(t.id, "hello");
  await b.settle();
  expect(b.agent.others.find((asked) => asked.method === "session/new")?.params).toMatchObject({
    _meta: { claudeCode: original.claudeCode, antigravity: { tier: true, systemPrompt: { append: "Links." } } },
  });
});

// session.rs:3941: only delegated sessions and bounded workers fail on option refusals.
it("configuration refusal policy distinguishes main, delegated, native and side sessions", () => {
  const b = makeBench(testAdapter("codex"));
  benches.push(b);
  const main = b.add();
  expect(failsOnConfigErrors("main", main)).toBe(false);
  expect(failsOnConfigErrors("subagent", main)).toBe(true);
  expect(failsOnConfigErrors("readonly_worker", main)).toBe(true);
  expect(failsOnConfigErrors("main", { ...main, parentId: "parent" })).toBe(true);
  expect(failsOnConfigErrors("main", { ...main, parentId: "parent", native: true })).toBe(false);
  expect(failsOnConfigErrors("main", { ...main, parentId: "parent", side: true })).toBe(false);
});

// session.rs:5382: live steering negotiation is declared consistently across real adapters.
it("each real adapter negotiates its steering protocol", () => {
  const supported = { _meta: { steering: { supported: true } } };
  expect(adapterOf("claude").protocol.liveSteering({})).toBe("sessionSteering");
  for (const harness of ["codex", "opencode"] as const) {
    expect(adapterOf(harness).protocol.liveSteering(supported)).toBe("sessionSteering");
    expect(adapterOf(harness).protocol.liveSteering({})).toBe("interruptRestart");
  }
  expect(adapterOf("antigravity").protocol.liveSteering({ agentInfo: { version: "1.5.29" } })).toBe("prompt");
  expect(adapterOf("antigravity").protocol.liveSteering({})).toBe("interruptRestart");
  expect(adapterOf("vibe").protocol.liveSteering(supported)).toBe("interruptRestart");
});

// session.rs:3969: the guidance goes with the first prompt, never with a command, and again once the context is emptied.
it("a prompt carries the guidance once, a command never, and again after a compaction", async () => {
  const b = makeBench(testAdapter("codex"));
  benches.push(b);
  const t = b.add({ harness: "codex" });
  const say = async (words: string) => {
    const number = b.agents.at(-1)?.prompts.length ?? 0;
    b.send(t.id, words);
    await b.settle();
    const sent = b.agent.promptText(number);
    b.agent.prompts[number]?.answer({ stopReason: "end_turn" });
    await b.settle();
    return sent;
  };
  expect(await say("ask Opus for a review")).toBe("ask Opus for a review\n\nm4code: guidance");
  expect(await say("continue")).toBe("continue");
  expect(await say("/compact")).toBe("/compact");
  expect(await say("continue")).toBe("continue\n\nm4code: guidance");
});

// session.rs:5382: a steer carrying attachments is interrupted and restarted only where the agent cannot take them.
it("each real adapter steers with attachments the way it takes them", () => {
  const plans = {
    claude: ["active", "active"],
    codex: ["active", "interruptRestart"],
    opencode: ["active", "interruptRestart"],
    antigravity: ["active", "active"],
    vibe: ["active", "active"],
  } as const;
  for (const [harness, [plain, withAttachments]] of Object.entries(plans) as [keyof typeof plans, readonly [string, string]][]) {
    expect([harness, decideSteer(adapterOf(harness), false)]).toEqual([harness, plain]);
    expect([harness, decideSteer(adapterOf(harness), true)]).toEqual([harness, withAttachments]);
  }
});
