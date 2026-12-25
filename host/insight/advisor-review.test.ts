import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { commitAll, repo, sh, write } from "../git/test-repo.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { createAsymmetric } from "./asymmetric.ts";
import { parseCoverage } from "./review-verdict.ts";

vi.setConfig({ testTimeout: 180_000 });
afterEach(closeTestHosts);

const WAIT = { timeout: 20_000, interval: 20 };
const CLEAN = "VERDICT: APPROVE\nCOVERED:\n- a.ts\n- b.ts\nEVIDENCE: the callers pass the same values.";
const NOT_REVIEWED = "This change has NOT been reviewed clean.";

describe("what a diff review's answer clears", () => {
  const scope = ["src/a.ts", "src/b.ts"];
  const read = (reply: string) => parseCoverage(reply, scope);

  it("accepts a short approval that states its scope", () => {
    expect(read("VERDICT: APPROVE\nCOVERED: src/a.ts, `./src/b.ts:12`\nEVIDENCE: fine")).toEqual({ verdict: "approved", reason: null, evidence: "fine", uncovered: [] });
    expect(read("**VERDICT: APPROVE**\n\n**Covered:**\n1. src/a.ts\n2. src\\b.ts")).toMatchObject({ verdict: "approved", uncovered: [] });
  });

  it.each<[string, string, string[]]>([
    ["", "the reviewer gave an empty answer", scope],
    ["Here is my plan: first I will read the files.", "the reviewer's answer did not start with a verdict", scope],
    ["VERDICT: APPROVE", "the reviewer did not say what it covered", scope],
    ["VERDICT: APPROVE\nCOVERED:\n", "the reviewer did not say what it covered", scope],
    ["VERDICT: APPROVE\nCOVERED: src/a.ts", "the reviewer approved only part of the change", ["src/b.ts"]],
    ["VERDICT: APPROVE\nHowever this is broken\nCOVERED: src/a.ts, src/b.ts", "the reviewer approved and went on to say more", scope],
    ["VERDICT: APPROVE\nCOVERED: src/a.ts, src/b.ts\nEVIDENCE: Required fixes: the lock.", "the reviewer approved and objected at once", []],
  ])("does not clear the change for %j", (reply, reason, uncovered) => {
    expect(read(reply)).toMatchObject({ verdict: "incomplete", reason, uncovered });
  });

  it("keeps the findings of a change request, and what it left unread", () => {
    expect(read("VERDICT: REQUEST_CHANGES\nCOVERED: src/a.ts\nEVIDENCE:\n- src/a.ts:3 off by one")).toEqual({
      verdict: "changes",
      reason: null,
      evidence: "- src/a.ts:3 off by one",
      uncovered: ["src/b.ts"],
    });
  });
});

async function setup() {
  const h = await testHost();
  const folder = await repo();
  write(folder, { "a.ts": "one\n", "b.ts": "one\n" });
  await commitAll(folder, "start");
  write(folder, { "a.ts": "two\n", "b.ts": "two\n" });
  const set = (path: string, value: unknown) => expect(h.host.settings.set([[path, value]], false)).toBe(null);
  set("claude_models", [{ id: "claude-opus-4-6", name: "Opus" }]);
  set("custom_subagents.codex_catalog", [{ id: "gpt-5.4", name: "GPT" }]);
  const asymmetric = createAsymmetric(h.host, { advice: h.advice, targets: () => ["claude", "codex"] });
  const parent = () => h.add({ cwd: folder, title: "Lead", model: "claude-opus-4-6", permission: "auto" });
  let taken = 0;
  /** A call, and the advisor's agent once it has the task. */
  const ask = async (args: Record<string, unknown>, deadline = Date.now() + 120_000) => {
    const result = Effect.runPromise(
      asymmetric.tool(parent().id, "ask_advisor", { question: "Is this right?", review: true, ...args }, deadline).pipe(
        Effect.match({ onSuccess: (words) => ({ ok: true, words }), onFailure: (error) => ({ ok: false, words: error.message }) }),
      ),
    );
    const tasked = () => h.agents.filter((agent) => agent.prompts.length === 1)[taken];
    await vi.waitFor(() => expect(tasked()).toBeDefined(), WAIT);
    const agent = tasked()!;
    taken++;
    const answer = (words: string) => {
      if (words !== "") agent.says(words);
      agent.prompts[0]!.answer({ stopReason: "end_turn" });
      return result;
    };
    return { agent, prompt: agent.promptText(0), answer, result };
  };
  const reviewed = async (words: string, args: Record<string, unknown> = {}) => (await ask(args)).answer(words);
  return { h, folder, asymmetric, parent, ask, reviewed };
}

describe("ask_advisor over a diff", () => {
  it("shows the advisor the host's scope and states what was reviewed", async () => {
    const t = await setup();
    write(t.folder, { "new.md": "notes\n" });
    const call = await t.ask({});
    expect(call.prompt).toContain("## Scope\n- a.ts\n- b.ts\n- new.md");
    expect(call.prompt).toContain("+two");
    expect(call.prompt).toContain("new.md (documentation, not shown)");
    const result = await call.answer("VERDICT: APPROVE\nCOVERED: a.ts, b.ts, new.md\nEVIDENCE: read all three");
    expect(result).toEqual({
      ok: true,
      words: "Diff review by Codex.\nScope (3 changed since HEAD): a.ts, b.ts, new.md\nVerdict: APPROVED\nUncovered: none\n\nread all three",
    });
  });

  it.each([
    ["an empty answer", "", "The worker gave an empty answer"],
    ["an unrelated answer", "Plan: refactor the parser next week.", "did not start with a verdict"],
    ["a partial answer", "VERDICT: APPROVE\nCOVERED: a.ts", "Uncovered: b.ts"],
  ])("fails as incomplete on %s", async (_what, words, said) => {
    const t = await setup();
    const result = await t.reviewed(words);
    expect(result.ok).toBe(false);
    expect(result.words).toContain(NOT_REVIEWED);
    expect(result.words).toContain(said);
    expect(result.words).toContain("Scope (2 changed since HEAD): a.ts, b.ts");
  });

  it("fails as incomplete when the advisor runs out of time", async () => {
    const t = await setup();
    const call = await t.ask({}, Date.now() + 20_000);
    const result = await call.result;
    expect(result.ok).toBe(false);
    expect(result.words).toContain("Timed out");
    expect(result.words).toContain("Uncovered: a.ts, b.ts");
  });

  it("can be limited to some files, and says what it left out", async () => {
    const t = await setup();
    const result = await t.reviewed("VERDICT: APPROVE\nCOVERED: a.ts", { paths: ["./a.ts"] });
    expect(result).toMatchObject({ ok: true });
    expect(result.words).toContain("Scope (1 changed since HEAD; 1 more outside `paths`, not reviewed): a.ts");
  });

  it("compares with the commit asked for", async () => {
    const t = await setup();
    await commitAll(t.folder, "second");
    const call = await t.ask({ base: "HEAD~1" });
    expect(call.prompt).toContain("## Scope\n- a.ts\n- b.ts");
    await call.answer(CLEAN);
  });

  it.each([
    [{}, "Nothing to review: no file differs from HEAD."],
    [{ base: "--output=x" }, "A diff review needs a git repository with a commit; `--output=x` names none here."],
    [{ paths: ["c.ts"] }, "Not among the files changed since HEAD: c.ts."],
  ])("starts no advisor for %j", async (args, words) => {
    const t = await setup();
    if (!("paths" in args)) await commitAll(t.folder, "second");
    const error = await Effect.runPromise(Effect.flip(t.asymmetric.tool(t.parent().id, "ask_advisor", { question: "q", review: true, ...args }, Date.now() + 30_000)));
    expect(error.message).toBe(words);
    expect(t.h.agents).toEqual([]);
  });

  it("leaves the index alone", async () => {
    const t = await setup();
    write(t.folder, { "new.ts": "new\n" });
    const status = await sh(t.folder, "status", "--porcelain");
    await t.reviewed("VERDICT: APPROVE\nCOVERED: a.ts, b.ts, new.ts");
    expect(await sh(t.folder, "status", "--porcelain")).toBe(status);
  });

  it("answers a design question as before", async () => {
    const t = await setup();
    const call = await t.ask({ review: false });
    expect(call.prompt).toContain("Give a read-only second opinion.");
    expect(await call.answer("Use the second one.")).toEqual({ ok: true, words: "Use the second one." });
  });
});

describe("a second review of the same files", () => {
  it("says they were reviewed, until one of them changes", async () => {
    const t = await setup();
    expect((await t.reviewed(CLEAN)).words).not.toContain("Note:");
    expect((await t.reviewed(CLEAN)).words).toContain("Note: An advisor (Codex) already reviewed these files, unchanged since, 1 min ago: approved.");
    // Part of what was reviewed is reviewed too.
    expect((await t.reviewed("VERDICT: APPROVE\nCOVERED: b.ts", { paths: ["b.ts"] })).words).toContain("already reviewed");
    write(t.folder, { "a.ts": "three\n" });
    expect((await t.reviewed(CLEAN)).words).not.toContain("Note:");
  });

  it("says one is running, and still runs", async () => {
    const t = await setup();
    const first = await t.ask({});
    const second = await t.ask({});
    expect((await second.answer(CLEAN)).words).toContain("is reviewing these files, in this same state, right now.");
    await first.answer(CLEAN);
  });

  it("does not count one that gave no verdict", async () => {
    const t = await setup();
    await t.reviewed("");
    await t.reviewed("VERDICT: APPROVE\nCOVERED: a.ts");
    expect((await t.reviewed(CLEAN)).words).not.toContain("Note:");
  });
});
