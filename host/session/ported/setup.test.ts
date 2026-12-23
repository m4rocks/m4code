import { Effect } from "effect";
import { afterEach, expect, it } from "vite-plus/test";

import { EMPTY_PLAN } from "../../harness/adapter.ts";
import { adapterOf } from "../../harness/registry.ts";
import { failsOnConfigErrors } from "../agent.ts";
import { makeBench, testAdapter } from "../bench.ts";
import { mergeMeta } from "../rules.ts";

const benches: ReturnType<typeof makeBench>[] = [];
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
