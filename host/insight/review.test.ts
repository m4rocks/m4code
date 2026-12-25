import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Fiber } from "effect";
import { afterEach, describe, expect, it, test, vi } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { commitAll, repo, sh, write } from "../git/test-repo.ts";
import { take } from "../git/snapshot.ts";
import { applyLimitPolicy, resumes } from "../jobs.ts";
import type { ReviewRequest, ReviewResult } from "../session/ports.ts";
import { closeTestHosts, type TestHost, testHost } from "../test-host.ts";
import { createReviews } from "./review.ts";
import { type CheckRun, followUpPrompt, isDocumentation, isTest, reviewChanges, reviewPrompt } from "./review-context.ts";
import { parseVerdict } from "./review-verdict.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeTestHosts);

const WAIT = { timeout: 20_000, interval: 20 };

describe("a verdict", () => {
  it.each(["VERDICT: APPROVE", "**VERDICT: APPROVE**", "## Verdict: Approve.\n", "`VERDICT: APPROVE`\n\n---", "**Verdict:** APPROVE", "__VERDICT__: **APPROVE**"])("approves %j", (reply) => {
    expect(parseVerdict(reply)).toEqual({ kind: "approved" });
  });

  it("takes the findings and counts the required ones", () => {
    const reply = "**VERDICT: REQUEST_CHANGES**\n\n### Required Fixes\n1. a\n   - detail\n2. b\n\n### Optional Improvements\n- c";
    expect(parseVerdict(reply)).toEqual({ kind: "changes", findings: "### Required Fixes\n1. a\n   - detail\n2. b\n\n### Optional Improvements\n- c", count: 2 });
  });

  it.each([
    ["", "the reviewer gave an empty answer"],
    ["  \n**\n", "the reviewer gave an empty answer"],
    ["LGTM", "the reviewer's answer did not start with a verdict"],
    ["Not LGTM. VERDICT: APPROVE", "the reviewer's answer did not start with a verdict"],
    ["Looks fine.\nVERDICT: APPROVE", "the reviewer's answer did not start with a verdict"],
    ["VERDICT: APPROVE or REQUEST_CHANGES", "the reviewer's answer did not start with a verdict"],
    ["VERDICT: APPROVE\nHowever this is broken", "the reviewer approved and went on to say more"],
    ["VERDICT: APPROVE\nVERDICT: REQUEST_CHANGES\n- x", "the reviewer gave two verdicts"],
    ["VERDICT: REQUEST_CHANGES\n- x\nVERDICT: APPROVE", "the reviewer gave two verdicts"],
    ["VERDICT: REQUEST_CHANGES\n", "the reviewer asked for changes without naming any"],
  ])("is no review for %j", (reply, reason) => {
    expect(parseVerdict(reply)).toEqual({ kind: "incomplete", reason });
  });
});

/** A file's patch with `added` lines and `removed` ones. */
const patch = (path: string, added: number, removed = 0, filler = "x") => ({
  path,
  text: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${`+${filler}\n`.repeat(added)}${`-${filler}\n`.repeat(removed)}`,
});
const both = (...files: ReturnType<typeof patch>[]) => reviewChanges(files, files);

describe("what is worth reviewing", () => {
  it("tells documentation and tests from code", () => {
    for (const path of ["README.md", "docs/a.mdx", "LICENSE", "notes.txt"]) expect(isDocumentation(path)).toBe(true);
    for (const path of ["requirements-dev.txt", "CMakeLists.txt", "src/license.ts", "docs/build.ts"]) expect(isDocumentation(path)).toBe(false);
    for (const path of ["a.test.ts", "tests/a.py", "src/__tests__/a.js", "pkg/a_test.go", "test_a.py", "a.spec.tsx"]) expect(isTest(path)).toBe(true);
    for (const path of ["src/latest.ts", "contest.py", "testing.ts"]) expect(isTest(path)).toBe(false);
  });

  it("is nothing for documentation, or under 30 changed lines in one file", () => {
    expect(both(patch("README.md", 500))).toBeNull();
    expect(both()).toBeNull();
    expect(both(patch("a.ts", 20, 9))).toBeNull();
    expect(both(patch("a.ts", 29), patch("README.md", 40))).toBeNull();
    expect(both(patch("a.ts", 20, 10))).not.toBeNull();
    expect(both(patch("a.ts", 1), patch("b.ts", 1))).not.toBeNull();
  });

  it("states every file and keeps production code and tests to budgets of their own", () => {
    const changes = both(patch("a.ts", 2, 1), patch("README.md", 3), patch("a.test.ts", 4));
    expect(changes?.stat).toBe("a.ts | +2 -1\nREADME.md | +3 -0\na.test.ts | +4 -0");
    expect(changes?.production).toContain("b/a.ts");
    expect(changes?.production).not.toContain("a.test.ts");
    expect(changes?.production).not.toContain("README.md");
    expect(changes?.tests).toContain("b/a.test.ts");
    expect(changes?.unseen).toEqual([]);
  });

  it("cuts at the tail of each budget and names what was not seen", () => {
    const line = "y".repeat(99);
    const changes = both(patch("a.ts", 100, 0, line), patch("b.ts", 250, 0, line), patch("c.ts", 10), patch("d.test.ts", 200, 0, line), patch("e.test.ts", 1));
    expect(changes?.production.length).toBeGreaterThan(28_000);
    expect(changes?.production.length).toBeLessThan(28_100);
    expect(changes?.tests.length).toBeGreaterThan(8_000);
    expect(changes?.tests.length).toBeLessThan(8_100);
    expect(changes?.unseen).toEqual(["b.ts (cut)", "c.ts (omitted)", "d.test.ts (cut)", "e.test.ts (omitted)"]);
  });
});

describe("the prompt", () => {
  const changes = reviewChanges([patch("a.ts", 40)], [patch("a.ts", 40)])!;
  const check = (passed: boolean): CheckRun => ({ passed, output: `${"o".repeat(3_000)}THE END` });

  it("carries the request, the facts and the end of the last check", () => {
    const prompt = reviewPrompt("add the thing", changes, check(true));
    expect(prompt).toContain("## Stage\nreview");
    expect(prompt).toContain("add the thing");
    expect(prompt).toContain("a.ts | +40 -0");
    expect(prompt).toContain("The last check passed.");
    expect(prompt).toContain("THE END");
    expect(prompt).not.toContain("o".repeat(2_000));
    expect(prompt).not.toContain("## Cut or omitted");
    expect(prompt).not.toContain("## Test Diff");
  });

  it("asks what is wrong while the checks fail, and tells the agent it may reject any finding", () => {
    const prompt = reviewPrompt("add the thing", changes, check(false));
    expect(prompt).toContain("## Stage\nstuck");
    expect(prompt).toContain("The project's checks are failing. Diagnose");
    expect(followUpPrompt("stuck", "F")).toContain("while the checks were failing");
    expect(followUpPrompt("review", "F")).toContain("You may reject any finding");
    expect(followUpPrompt("review", "F")).toMatch(/^\[m4code notice\] Completion review\.[\s\S]*\n\nF$/);
  });
});

const BIG = Array.from({ length: 40 }, (_, line) => `export const v${line} = ${line};`).join("\n");

/** A repository with the user's own unstaged and staged edits, a snapshot, and a host to review in it. */
async function setup() {
  const h = await testHost();
  const folder = await repo();
  write(folder, { "kept.ts": "old\n", "staged.ts": "old\n" });
  await commitAll(folder, "start");
  write(folder, { "kept.ts": "the user's own edit\n", "staged.ts": "staged by the user\n", "mine.ts": `// the user's file\n${BIG}` });
  await sh(folder, "add", "staged.ts");
  const thread = h.add({ cwd: folder, title: "Lead", model: "claude-opus-4-6", permission: "auto" });
  const base = await Effect.runPromise(take(folder, thread.id));
  const set = (path: string, value: unknown) => expect(h.host.settings.set([[path, value]], false)).toBe(null);
  set("claude_models", [{ id: "claude-opus-4-6", name: "Opus" }]);
  set("custom_subagents.codex_catalog", [{ id: "gpt-5.4", name: "GPT" }]);
  set("review_model", null);
  const allowed: Harness[] = ["claude", "codex"];
  const reviews = createReviews(h.host, { advice: h.advice, targets: () => allowed });
  const reviewers: string[] = [];
  const request = (rest: Partial<ReviewRequest> = {}): ReviewRequest => ({
    thread: h.host.db.thread(thread.id)!,
    folder,
    base,
    request: "add the values",
    since: 1_000,
    model: "claude-opus-4-6",
    started: (_child, reviewer) => void reviewers.push(reviewer),
    ...rest,
  });
  const run = (rest: Partial<ReviewRequest> = {}) => Effect.runPromise(reviews.run(request(rest)));
  return { h, folder, thread, set, reviews, reviewers, request, run, allowed };
}

const index = (folder: string) => readFileSync(join(folder, ".git", "index"));

/** The reviewer's agent and session, once it has its task. */
async function reviewer(h: TestHost, parent: ThreadSummary) {
  await vi.waitFor(() => expect(h.agents.some((agent) => agent.prompts.length === 1)).toBe(true), WAIT);
  const agent = h.agents.find((known) => known.prompts.length === 1)!;
  const child = h.host.db.threads().find((known) => known.parentId === parent.id)!;
  const answer = (words: string) => {
    if (words !== "") agent.says(words);
    agent.prompts[0]?.answer({ stopReason: "end_turn" });
  };
  return { agent, child, answer, prompt: agent.promptText(0) };
}

async function reviewed(words: string, rest: Partial<ReviewRequest> = {}) {
  const t = await setup();
  write(t.folder, { "feature.ts": BIG });
  const result = t.run(rest);
  const worker = await reviewer(t.h, t.thread);
  worker.answer(words);
  return { ...t, worker, result: await result };
}

describe("a review", () => {
  it("shows the reviewer only what this request changed, and leaves the index alone", async () => {
    const t = await setup();
    write(t.folder, { "feature.ts": BIG, "kept.ts": "the user's own edit\nand the agent's\n" });
    const before = index(t.folder);
    const status = await sh(t.folder, "status", "--porcelain");
    const result = t.run();
    const worker = await reviewer(t.h, t.thread);
    expect(worker.prompt).toContain("add the values");
    expect(worker.prompt).toContain("feature.ts | +40 -0");
    expect(worker.prompt).toContain("+and the agent's");
    expect(worker.prompt).not.toContain("mine.ts");
    expect(worker.prompt).not.toContain("staged.ts");
    expect(worker.prompt).not.toContain("+the user's own edit");
    // Read-only, on a hidden session with the tools that only read.
    expect(worker.child).toMatchObject({ permission: "read-only", side: true, title: "Completion review" });
    expect(t.h.host.db.threadMeta(worker.child.id)).toMatchObject({ mcpProfile: "readonly_worker", asymmetricKind: "review" });
    worker.answer("VERDICT: APPROVE");
    expect(await result).toEqual({ kind: "approved", reviewer: "Codex", checksFailed: false });
    expect(index(t.folder).equals(before)).toBe(true);
    expect(await sh(t.folder, "status", "--porcelain")).toBe(status);
    expect(t.reviewers).toEqual(["Codex"]);
  });

  it("asks for changes with the follow-up the agent gets", async () => {
    const { result } = await reviewed("VERDICT: REQUEST_CHANGES\n### Required Fixes\n- one");
    expect(result).toMatchObject({ kind: "changes", reviewer: "Codex", count: 1, findings: "### Required Fixes\n- one" });
    expect((result as { followUp: string }).followUp).toContain("A senior staff engineer reviewed your diff");
  });

  it.each(["", "Looks fine to me."])("is incomplete for the answer %j", async (words) => {
    const { result } = await reviewed(words);
    expect(result).toMatchObject({ kind: "incomplete", reviewer: "Codex" });
  });

  it("is incomplete when the reviewer spoke only before reading", async () => {
    const t = await setup();
    write(t.folder, { "feature.ts": BIG });
    const result = t.run();
    const worker = await reviewer(t.h, t.thread);
    worker.agent.says("VERDICT: APPROVE");
    worker.agent.update({ sessionUpdate: "tool_call", toolCallId: "1", title: "Read feature.ts", kind: "read", status: "completed" });
    worker.answer("");
    expect(await result).toEqual({ kind: "incomplete", reviewer: "Codex", reason: "The worker ended without an answer after reading." });
  });

  it("asks about the failing check of this request, and never calls that a clean approval", async () => {
    const t = await setup();
    write(t.folder, { "feature.ts": BIG });
    t.h.host.db.updateThreadMeta(t.thread.id, (meta) => {
      meta["lastCheck"] = { at: 2_000, passed: false, output: "expected 1, got 2" };
    });
    const result = t.run();
    const worker = await reviewer(t.h, t.thread);
    expect(worker.prompt).toContain("## Stage\nstuck");
    expect(worker.prompt).toContain("expected 1, got 2");
    worker.answer("VERDICT: APPROVE");
    expect(await result).toMatchObject({ kind: "approved", checksFailed: true });
  });

  it("leaves a check from an earlier request out", async () => {
    const t = await setup();
    write(t.folder, { "feature.ts": BIG });
    t.h.host.db.updateThreadMeta(t.thread.id, (meta) => {
      meta["lastCheck"] = { at: 500, passed: false, output: "old failure" };
    });
    const result = t.run();
    const worker = await reviewer(t.h, t.thread);
    expect(worker.prompt).not.toContain("old failure");
    worker.answer("VERDICT: APPROVE");
    await result;
  });

  it("is nothing, and starts nobody, for a change not worth one", async () => {
    const t = await setup();
    write(t.folder, { "README.md": BIG, "kept.ts": "one line\n" });
    expect(await t.run()).toEqual({ kind: "nothing" });
    expect(t.h.agents).toEqual([]);
  });

  it("is incomplete when the changes cannot be read", async () => {
    const t = await setup();
    const result = await t.run({ base: "0000000000000000000000000000000000000000" });
    expect(result).toMatchObject({ kind: "incomplete", reviewer: null });
    expect(t.h.agents).toEqual([]);
  });

  it("stops its reviewer when interrupted", async () => {
    const t = await setup();
    write(t.folder, { "feature.ts": BIG });
    const fiber = Effect.runFork(t.reviews.run(t.request()));
    const worker = await reviewer(t.h, t.thread);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await vi.waitFor(() => expect(t.h.host.sessions.running(worker.child.id)).toBeNull(), WAIT);
    expect(worker.agent.terminated).toBe(true);
  });
});

describe("the reviewer", () => {
  const choose = async (t: Awaited<ReturnType<typeof setup>>, rest: Partial<ReviewRequest> = {}): Promise<[ReviewResult["kind"], string | null]> => {
    write(t.folder, { "feature.ts": BIG });
    const result = t.run(rest);
    const settled = result.then(() => null);
    const worker = await Promise.race([reviewer(t.h, t.thread), settled]);
    worker?.answer("VERDICT: APPROVE");
    const { kind } = await result;
    return [kind, worker === null ? null : `${worker.child.harness}:${worker.child.model}`];
  };

  it("is never the session's own model when left to m4code", async () => {
    const t = await setup();
    // Only the session's own agent may be used, and its first strong model is the session's own.
    t.allowed.splice(0, t.allowed.length, "claude");
    t.set("claude_models", [
      { id: "claude-opus-4-6", name: "Opus" },
      { id: "claude-sonnet-5", name: "Sonnet" },
    ]);
    expect(await choose(t)).toEqual(["approved", "claude:claude-sonnet-5"]);
  });

  it("is the model that was chosen, even the session's own", async () => {
    const t = await setup();
    t.set("review_model", { harness: "claude", id: "claude-opus-4-6" });
    expect(await choose(t)).toEqual(["approved", "claude:claude-opus-4-6"]);
  });

  it("is skipped with the reason when nobody has quota left", async () => {
    const t = await setup();
    for (const harness of ["claude", "codex"] as const) t.h.host.db.saveUsageWindow(harness, "five_hour", "5-hour", 100, Date.now() + 600_000, 300);
    write(t.folder, { "feature.ts": BIG });
    expect(await t.run()).toEqual({ kind: "skipped", reason: "No eligible worker model with remaining quota." });
  });
});

describe("whether it is on", () => {
  test("off by default, from the setting, and a session's own choice over it", async () => {
    const h = await testHost();
    const thread = h.add();
    const reviews = createReviews(h.host, { advice: h.advice, targets: () => [] });
    const pick = (model: unknown) => h.call(h.client(), "intelligence.advisor", { id: thread.id, model, role: "review" });
    expect(h.host.settings.current.review_model).toBe("none");
    expect(reviews.on(thread)).toBe(false);
    for (const [model, chosen] of [["auto", { model: null }], [{ harness: "codex", id: "gpt" }, { model: "codex:gpt" }], ["none", null]] as const) {
      expect(await pick(model)).toBe(true);
      expect(h.advice.reviewChoice(thread.id)).toEqual(chosen);
      expect(await h.call(h.client(["read"]), "intelligence.session", { id: thread.id })).toEqual({ advisor: null, review: model });
    }
    h.host.settings.set([["review_model", null]], false);
    expect(reviews.on(thread)).toBe(false);
    await pick(null);
    expect(h.advice.reviewChoice(thread.id)).toEqual({ model: null });
    expect(reviews.on(thread)).toBe(true);
    expect(reviews.on({ ...thread, parentId: "p" })).toBe(false);
    expect(reviews.on({ ...thread, parentId: "p", side: true })).toBe(false);
    expect(await pick("sometimes")).toMatchObject({ code: "bad_request" });
    expect(await h.call(h.client(), "intelligence.advisor", { id: thread.id, model: "auto" })).toMatchObject({ code: "bad_request" });
  });
});

test("a limited hidden worker is never carried on, by resuming or handing off", async () => {
  const h = await testHost();
  const parent = h.add();
  const worker = h.add({ parentId: parent.id, side: true, status: "limited" });
  h.host.db.setThreadMeta(worker.id, { asymmetricKind: "review" });
  h.host.settings.set([["limit_policy", { kind: "autoResume" }]], false);
  expect(resumes(h.host, h.host.db.thread(worker.id)!)).toBe(false);
  const side = h.add({ parentId: parent.id, side: true, status: "limited" });
  expect(resumes(h.host, h.host.db.thread(side.id)!)).toBe(true);
  h.host.settings.set([["limit_policy", { kind: "handoff", harness: "codex", model: null }]], false);
  applyLimitPolicy(h.host, worker.id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(h.agents).toEqual([]);
});
