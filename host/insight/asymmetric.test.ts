import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, test, vi } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { Failure } from "../base/errors.ts";
import { commitAll, repo, write } from "../git/test-repo.ts";
import { closeTestHosts, type TestHost, testHost } from "../test-host.ts";
import { createAsymmetric, isSmallModel, truncated, type WorkerKind } from "./asymmetric.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeTestHosts);

const WAIT = { timeout: 20_000, interval: 20 };
const MINUTE = 60_000;

const info = (harness: Harness, ...ids: string[]): HarnessInfo => ({
  harness,
  name: harness,
  enabled: true,
  problem: null,
  models: ids.map((id) => ({ id, name: id })),
  efforts: ["low", "medium", "high"],
  permissions: ["read-only", "auto", "full-access"],
  capabilities: [],
  steering: "active",
  steeringInterruptsTools: false,
  steeringAcceptsAttachments: true,
  commands: [],
});
const infos = [info("claude", "claude-opus-4-6", "claude-haiku-4-5"), info("codex", "gpt-5.4", "gpt-5.4-mini")];

async function setup() {
  const h = await testHost();
  const asymmetric = createAsymmetric(h.host, { advice: h.advice, targets: () => ["claude", "codex"] });
  const set = (path: string, value: unknown) => expect(h.host.settings.set([[path, value]], false)).toBe(null);
  set("claude_models", [{ id: "claude-opus-4-6", name: "Opus" }]);
  set("custom_subagents.codex_catalog", [{ id: "gpt-5.4", name: "GPT" }]);
  const pick = (parent: ThreadSummary, kind: WorkerKind, harness: string | null = null, model: string | null = null) =>
    asymmetric.resolveWorker(infos, parent, kind, harness, model);
  const used = (harness: Harness, percent: number) =>
    h.host.db.saveUsageWindow(harness, "five_hour", "5-hour", percent, Date.now() + 10 * MINUTE, 300);
  const call = (parent: ThreadSummary, name: string, args: unknown, deadline = Date.now() + 120_000) =>
    Effect.runPromise(asymmetric.tool(parent.id, name, args, deadline));
  // A short deadline: a refusal that stopped refusing then fails on its words rather than waiting for a worker.
  const refusal = (parent: ThreadSummary, name: string, args: unknown, deadline = Date.now() + 5_000) =>
    Effect.runPromise(Effect.flip(asymmetric.tool(parent.id, name, args, deadline))).then((error) => error.message);
  return { h, asymmetric, set, pick, used, call, refusal };
}
const parentOf = (h: TestHost, rest: Partial<ThreadSummary> = {}) =>
  h.add({ title: "Lead", model: "claude-opus-4-6", permission: "auto", ...rest });
const taken = new WeakSet<object>();
/** The worker's session and agent, once it has its task. */
async function worker(h: TestHost, parent: ThreadSummary) {
  const tasked = () => h.agents.find((agent) => agent.prompts.length === 1 && !taken.has(agent));
  await vi.waitFor(() => expect(tasked()).toBeDefined(), WAIT);
  const agent = tasked()!;
  taken.add(agent);
  const child = h.host.db.threads().find((thread) => thread.parentId === parent.id)!;
  return { child, agent, prompt: agent.promptText(0) };
}

test("a quick worker takes a small model and advice a strong one from another agent", async () => {
  const { h, pick } = await setup();
  const parent = parentOf(h);
  expect(pick(parent, "fast")).toMatchObject({ harness: "claude", model: "claude-haiku-4-5" });
  expect(pick(parent, "strong")).toMatchObject({ harness: "codex", model: "gpt-5.4" });
  for (const small of ["gemini-2.5-flash", "gpt-5.4-mini", "claude-haiku-4-5"]) expect(isSmallModel(small)).toBe(true);
  for (const large of ["gemini-2.5-pro", "claude-opus-4-6", "minimax"]) expect(isSmallModel(large)).toBe(false);
});

test("quota steers the choice away from an agent that is low or spent", async () => {
  const { h, pick, used } = await setup();
  const parent = parentOf(h);
  used("claude", 95);
  expect(pick(parent, "fast")).toMatchObject({ harness: "codex", model: "gpt-5.4-mini" });
  used("codex", 100);
  expect(pick(parent, "fast")).toMatchObject({ harness: "claude" });
  expect(pick(parent, "strong", null, "codex:gpt-5.4")).toBeInstanceOf(Failure);
  used("claude", 100);
  expect(pick(parent, "strong")).toMatchObject({ message: "No eligible worker model with remaining quota." });
});

test("a model named alone is found, and an agent with a problem or without the right is skipped", async () => {
  const { h, asymmetric, set, pick } = await setup();
  const parent = parentOf(h);
  expect(pick(parent, "fast", null, "gpt-5.4-mini")).toMatchObject({ harness: "codex" });
  expect(pick(parent, "fast", null, "missing")).toBeInstanceOf(Failure);
  expect(pick(parent, "fast", "codex")).toMatchObject({ harness: "codex" });
  const none = "No healthy, permitted worker models. Check harness, model and subagent permissions in Settings.";
  const broken = infos.map((one) => ({ ...one, problem: "unavailable" }));
  expect(asymmetric.resolveWorker(broken, parent, "fast", null, null)).toMatchObject({ message: none });
  const writeOnly = infos.map((one) => ({ ...one, permissions: ["auto" as const] }));
  expect(asymmetric.resolveWorker(writeOnly, parent, "strong", null, null)).toMatchObject({ message: none });
  // A fixer edits, so it needs edits to be allowed, not the read-only mode.
  expect(asymmetric.resolveWorker(writeOnly, parent, "fixer", null, null)).toMatchObject({ harness: "claude" });
  set("claude_subagents.edits", false);
  set("custom_subagents.codex_edits", false);
  expect(pick(parent, "fixer")).toMatchObject({ message: none });
  const only = createAsymmetric(h.host, { advice: h.advice, targets: () => [] });
  expect(only.resolveWorker(infos, parent, "strong", null, null)).toMatchObject({ message: none });
});

test("a subagent cannot start workers, and an unknown session or tool is refused", async () => {
  const { h, asymmetric, refusal } = await setup();
  const parent = parentOf(h);
  const child = h.add({ parentId: parent.id });
  for (const name of ["ask_advisor", "scout_context", "offload_fix"]) {
    expect(await refusal(child, name, { question: "q" })).toBe(`Subagents cannot call \`${name}\` (recursion is disabled).`);
  }
  expect(await refusal(parent, "rewrite_all", {})).toBe("m4code has no asymmetric workflow tool rewrite_all.");
  const nobody = await Effect.runPromise(Effect.flip(asymmetric.tool("nobody", "ask_advisor", {}, Date.now() + 9_000)));
  expect(nobody.message).toBe("m4code doesn't know this session.");
  expect(h.host.db.threads()).toHaveLength(2);
});

test("offload_fix never runs from a read-only session, and wants a command, diagnostics and files", async () => {
  const { h, set, refusal } = await setup();
  const full = { command: "cargo check", diagnostics: "error", files: ["src/lib.rs"] };
  const readOnly = "`offload_fix` cannot run from a Read Only session because the fixer must edit files.";
  expect(await refusal(parentOf(h, { permission: "read-only" }), "offload_fix", full)).toBe(readOnly);
  // No permission of its own: the default decides, and with none it is read-only.
  set("new_session.permission_mode", null);
  expect(await refusal(parentOf(h, { permission: null }), "offload_fix", full)).toBe(readOnly);
  set("new_session.permission_mode", "read-only");
  expect(await refusal(parentOf(h, { permission: null }), "offload_fix", full)).toBe(readOnly);
  const parent = parentOf(h);
  expect(await refusal(parent, "offload_fix", { ...full, command: " " })).toContain("Pass `command`");
  expect(await refusal(parent, "offload_fix", { ...full, diagnostics: null })).toContain("Pass `diagnostics`");
  expect(await refusal(parent, "offload_fix", { ...full, files: [" ", 3] })).toContain("Pass `files`");
  expect(h.host.db.threads().filter((thread) => thread.parentId !== null)).toEqual([]);
});

test("ask_advisor passes the 60s question timeout or 180s review timeout to its worker", async () => {
  for (const [review, seconds] of [[false, 60], [true, 180]] as const) {
    const { h, asymmetric } = await setup();
    const folder = await repo();
    write(folder, { "a.ts": "one\n" });
    await commitAll(folder, "start");
    write(folder, { "a.ts": "two\n" });
    const parent = parentOf(h, { cwd: folder, permission: "auto" });
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const call = yield* asymmetric.tool(parent.id, "ask_advisor", { question: "q", review }, Date.now() + 300_000).pipe(
            Effect.forkScoped,
          );
          yield* Effect.promise(() => worker(h, parent));
          yield* TestClock.adjust(seconds * 1_000);
          return yield* Effect.race(
            Fiber.join(call).pipe(
              Effect.match({
                onSuccess: (words) => ({ ok: true, words }),
                onFailure: (error) => ({ ok: false, words: error.message }),
              }),
            ),
            Effect.as(Effect.promise(() => new Promise((done) => setTimeout(done, 300))), null),
          );
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
    expect(result).toMatchObject({ ok: false });
    expect(result?.words).toContain(`Timed out after ${seconds}s`);
  }
});

test("questions are bounded, the scout can be switched off, and no worker starts past the deadline", async () => {
  const { h, set, refusal } = await setup();
  const parent = parentOf(h);
  expect(await refusal(parent, "ask_advisor", {})).toBe("Pass a specific decision or blocker in `question`.");
  for (const args of [{ question: "q".repeat(2_001) }, { question: "q", context: "c".repeat(24_001) }]) {
    expect(await refusal(parent, "ask_advisor", args)).toBe("Summarize the question in 2,000 characters and context in 24,000.");
  }
  expect(await refusal(parent, "scout_context", {})).toBe("Pass `question` describing what to locate in the codebase.");
  expect(await refusal(parent, "scout_context", { question: "q".repeat(6_001) })).toContain("6,000 characters");
  for (const focus_paths of [Array.from({ length: 21 }, () => "a"), ["a".repeat(4_001)]]) {
    expect(await refusal(parent, "scout_context", { question: "q", focus_paths })).toContain("at most 20 focus paths");
  }
  for (const name of ["scout_context", "ask_advisor"]) {
    expect(await refusal(parent, name, { question: "where?" }, Date.now())).toBe("No time remaining before the tool deadline.");
  }
  set("scout_model", "none");
  expect(await refusal(parent, "scout_context", { question: "where?" })).toBe("Context scout is disabled in Settings.");
  expect(h.host.db.threads()).toHaveLength(1);
});

test("the advisor is a read-only worker whose answer comes back, and it ends with its turn", async () => {
  const { h, call } = await setup();
  const parent = parentOf(h);
  const asked = call(parent, "ask_advisor", { question: "Which way?", context: "Two ways." });
  const { child, agent, prompt } = await worker(h, parent);
  expect(child).toMatchObject({ side: true, permission: "read-only", title: "Read-only Advisor", cwd: parent.cwd });
  expect(h.host.db.threadMeta(child.id)).toMatchObject({ mcpProfile: "readonly_worker", asymmetricKind: "advisor" });
  expect(prompt).toContain("Question: Which way?\nContext: Two ways.");
  agent.says("Take the left one.");
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  expect(await asked).toBe("Take the left one.");
  await vi.waitFor(() => expect(h.host.sessions.running(child.id)).toBe(null), WAIT);
});

test("the advisor the user chose is used, and a choice that cannot run is passed over", async () => {
  const { h, set, call } = await setup();
  set("advisor_model", { harness: "claude", id: "claude-opus-4-6" });
  const parent = parentOf(h);
  const asked = call(parent, "ask_advisor", { question: "q" });
  const first = await worker(h, parent);
  expect(first.child).toMatchObject({ harness: "claude", model: "claude-opus-4-6" });
  first.agent.says("ok");
  first.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await asked;

  set("advisor_model", { harness: "claude", id: "gone" });
  const other = parentOf(h);
  const again = call(other, "ask_advisor", { question: "q" });
  const second = await worker(h, other);
  expect(second.child).toMatchObject({ harness: "codex", model: "gpt-5.4" });
  second.agent.says("ok");
  second.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  expect(await again).toBe("ok");
});

test("an explicit harness or model overrides the chosen advisor, and a spent one falls back", async () => {
  const { h, set, call, used } = await setup();
  set("advisor_model", { harness: "claude", id: "claude-opus-4-6" });
  const parent = parentOf(h);
  const byHarness = call(parent, "ask_advisor", { question: "q", harness: "codex" });
  const chosenHarness = await worker(h, parent);
  expect(chosenHarness.child).toMatchObject({ harness: "codex" });
  chosenHarness.agent.says("ok");
  chosenHarness.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await byHarness;

  const other = parentOf(h);
  const byModel = call(other, "ask_advisor", { question: "q", model: "codex:gpt-5.4" });
  const chosenModel = await worker(h, other);
  expect(chosenModel.child).toMatchObject({ harness: "codex", model: "gpt-5.4" });
  chosenModel.agent.says("ok");
  chosenModel.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await byModel;

  used("claude", 100);
  const third = parentOf(h);
  const fallback = call(third, "ask_advisor", { question: "q" });
  const chosenFallback = await worker(h, third);
  expect(chosenFallback.child).toMatchObject({ harness: "codex", model: "gpt-5.4" });
  chosenFallback.agent.says("ok");
  chosenFallback.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  expect(await fallback).toBe("ok");
});

test("the scout model setting steers the scout to that model", async () => {
  const { h, set, call } = await setup();
  set("claude_models", [
    { id: "claude-opus-4-6", name: "Opus" },
    { id: "claude-haiku-4-5", name: "Haiku" },
  ]);
  set("custom_subagents.codex_catalog", [
    { id: "gpt-5.4", name: "GPT" },
    { id: "gpt-5.4-mini", name: "Mini" },
  ]);
  const auto = parentOf(h);
  const autoCall = call(auto, "scout_context", { question: "Where is routing?" });
  const automatic = await worker(h, auto);
  expect(automatic.child).toMatchObject({ harness: "claude", model: "claude-haiku-4-5" });
  automatic.agent.says("pack");
  automatic.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  expect(await autoCall).toBe("[Context Scout pack]\npack");

  set("scout_model", { harness: "codex", id: "gpt-5.4-mini" });
  const steered = parentOf(h);
  const steeredCall = call(steered, "scout_context", { question: "Where is routing?" });
  const chosen = await worker(h, steered);
  expect(chosen.child).toMatchObject({ harness: "codex", model: "gpt-5.4-mini" });
  chosen.agent.says("pack");
  chosen.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await steeredCall;
});

test("a scout says so on the parent's timeline and answers with its pack", async () => {
  const { h, call } = await setup();
  const parent = parentOf(h);
  const asked = call(parent, "scout_context", { question: "Where is routing?", focus_paths: [" src ", ""], max_files: 99 });
  const { child, agent, prompt } = await worker(h, parent);
  expect(prompt).toContain("at most 20 key files");
  expect(prompt).toContain("Task:\nWhere is routing?\nFocus paths to check first: src");
  expect(h.host.db.threadMeta(child.id)).toMatchObject({ mcpProfile: "readonly_worker", asymmetricKind: "scout" });
  agent.says("x".repeat(9_000));
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  const pack = await asked;
  expect(pack).toMatch(/^\[Context Scout pack\]\nx+\n\[truncated to 8000 chars\]$/);
  await vi.waitFor(() => expect(JSON.stringify(h.host.db.entries(parent.id))).toContain("Context scout ("), WAIT);
});

test("a fixer gets no more than its parent, and one still working at its limit is left to be waited for", async () => {
  const { h, call } = await setup();
  const parent = parentOf(h, { permission: "auto" });
  // Time for the start and a second of the turn.
  const asked = call(
    parent,
    "offload_fix",
    { command: "vp test", diagnostics: "1 failed", files: ["a.ts", "b.ts"] },
    Date.now() + 3_500,
  );
  const { child, prompt } = await worker(h, parent);
  expect(child).toMatchObject({ permission: "auto", side: true });
  expect(h.host.db.threadMeta(child.id)).toMatchObject({ mcpProfile: "subagent", asymmetricKind: "offload_fix" });
  expect(prompt).toContain("Target files: a.ts, b.ts");
  expect(await asked).toBe(
    `Mechanical Fixer is still running (subagent \`${child.id}\`). Wait with \`wait_subagent\` before editing the same files.`,
  );
  expect(h.host.sessions.running(child.id)).not.toBe(null);
});

test("a worker that runs out of time, fails or stops early says so and is ended", async () => {
  const { h, refusal } = await setup();
  const late = parentOf(h);
  const timedOut = refusal(late, "ask_advisor", { question: "q" }, Date.now() + 3_500);
  const slow = await worker(h, late);
  expect(await timedOut).toBe(`Read-only Advisor: Timed out after 1s (worker ${slow.child.id}).`);
  await vi.waitFor(() => expect(h.host.db.thread(slow.child.id)?.status).not.toBe("working"), WAIT);

  const failing = parentOf(h);
  const failed = refusal(failing, "ask_advisor", { question: "q" });
  const broken = await worker(h, failing);
  broken.agent.prompts[0]!.refuse("the model is down");
  expect(await failed).toContain("Read-only Advisor: ");
  expect(await failed).toContain("the model is down");
});

test("advising and fixing are possible only while a worker could be found", async () => {
  const { h, set, asymmetric } = await setup();
  const parent = parentOf(h);
  await Effect.runPromise(h.host.harnesses.list);
  expect([asymmetric.canAdvise(parent), asymmetric.canFix(parent)]).toEqual([true, true]);
  set("claude_subagents.edits", false);
  set("custom_subagents.codex_edits", false);
  expect([asymmetric.canAdvise(parent), asymmetric.canFix(parent)]).toEqual([true, false]);
  expect(truncated("short", 40)).toBe("short");
});

test("an advisor with no answer fails and says why", async () => {
  const { h, asymmetric } = await setup();
  const ask = async (speak: (agent: Awaited<ReturnType<typeof worker>>["agent"]) => void) => {
    const parent = parentOf(h);
    const asked = Effect.runPromise(Effect.flip(asymmetric.tool(parent.id, "ask_advisor", { question: "q" }, Date.now() + 120_000)));
    const advisor = await worker(h, parent);
    speak(advisor.agent);
    advisor.agent.prompts[0]!.answer({ stopReason: "end_turn" });
    return (await asked).message;
  };
  expect(await ask((agent) => agent.says("  \n"))).toBe("Read-only Advisor: The worker gave an empty answer.");
  expect(
    await ask((agent) => {
      agent.says("Let me look.");
      agent.update({ sessionUpdate: "tool_call", toolCallId: "1", title: "Read a.ts", kind: "read", status: "completed" });
    }),
  ).toBe("Read-only Advisor: The worker ended without an answer after reading.");
});
