import { Effect } from "effect";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import { at } from "../../base/json.ts";
import { repo, sh } from "../../git/test-repo.ts";
import { createAttachedGithub } from "../../github/attached.ts";
import { adapterOf } from "../../harness/registry.ts";
import { SOURCE_CONTROL_PREFERENCE } from "../../harness/thread/prompt.ts";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "../bench.ts";
import { closeTestHosts, testHost } from "../../test-host.ts";
import type { GithubSupport, SessionHost } from "../ports.ts";

const benches: ReturnType<typeof makeBench>[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
const bench = (harness: Harness = "claude", override: Partial<SessionHost> = {}) => {
  const b = makeBench(testAdapter(harness, {}, adapterOf(harness).protocol), override);
  benches.push(b);
  return b;
};
afterEach(async () => {
  for (const b of benches.splice(0)) await b.close();
});

// session.rs:5639: a full echoed retry prompt never creates a second user entry. An agent echoes what it was sent,
// which here is the words, m4code's guidance and the preference, in one chunk or one per block.
for (const [how, echo] of [
  ["in one chunk", (blocks: string[]) => [blocks.join("")]],
  ["block by block", (blocks: string[]) => blocks],
] as const)
  it(`a retry prompt echoed ${how} does not duplicate the user message`, async () => {
    const b = bench("antigravity");
    b.settings.disable_agent_attribution = true;
    const t = b.add({ harness: "antigravity" });
    const words = "Please retry this request:\n\nchange the worktree please";
    b.send(t.id, words, { origin: { kind: "retry", model: null, thinking: null } });
    await b.settle();
    const sent = at(b.agent.prompts[0]?.params, "prompt") as { text: string }[];
    expect(sent.map((block) => block.text)).toEqual([words, "\n\nm4code: guidance", SOURCE_CONTROL_PREFERENCE]);
    for (const text of echo(sent.map((block) => block.text)))
      b.agent.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    await b.pass(250);
    expect(b.entries(t.id).filter((entry) => "User" in entry)).toEqual([{ User: words }]);
  });

// session.rs:5662: mentions see the complete streamed reply, never a partial URL.
it("GitHub mentions receive the assembled reply at turn completion", async () => {
  const seen: string[] = [];
  const b = bench("antigravity", {
    github: {
      observe: () => {},
      mentions: (_id, _folder, words) => {
        seen.push(words);
      },
      isViewed: () => false,
      defer: () => {},
      refresh: () => {},
    },
  });
  const t = b.add({ harness: "antigravity" });
  b.send(t.id, "go");
  await b.settle();
  b.agent.says("[PR #123 details](https://github.com/org/repo/pull/1");
  b.agent.says("23) fixes issue #42.");
  await b.settle();
  expect(seen).toEqual([]);
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(seen).toContain("[PR #123 details](https://github.com/org/repo/pull/123) fixes issue #42.");
});

// session.rs:5884: a refusal without a percentage is recorded as fully used.
it("a refused rate limit without utilization is 100 percent", async () => {
  const used: unknown[] = [];
  const b = bench("claude");
  const usage = b.host.usage;
  const custom = bench("claude", {
    usage: {
      ...usage,
      recordRateLimit: (...args) => {
        used.push(args);
      },
    },
  });
  const t = custom.add();
  custom.send(t.id, "go");
  await custom.settle();
  custom.agent.emit({
    type: "extension",
    method: "_claude/rate_limit",
    params: { kind: "five_hour", status: "allowed", utilization: null, resetsAt: 4_000_000_000 },
  });
  await custom.settle();
  expect(used).toEqual([]);
  custom.agent.emit({
    type: "extension",
    method: "_claude/rate_limit",
    params: { kind: "five_hour", status: "rejected", utilization: null, resetsAt: 4_000_000_000 },
  });
  await custom.settle();
  expect(used).toEqual([["claude", "five_hour", 1, 4_000_000_000]]);
});

// session.rs:5470: repeated failures trigger hidden advice and a visible acknowledgment only after injection.
it("three consecutive tool failures nudge the advisor invisibly", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "investigate");
  await b.settle();
  for (let i = 1; i <= 3; i++) {
    b.agent.update({
      sessionUpdate: "tool_call",
      toolCallId: `fail-${i}`,
      kind: "execute",
      title: `Bash test ${i}`,
      status: "in_progress",
      rawInput: { command: `cargo test case_${i}` },
    });
    b.agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: `fail-${i}`,
      status: "failed",
      rawOutput: { exitCode: 101 },
    });
  }
  await b.settle();
  expect(b.agent.steers).toHaveLength(1);
  expect(JSON.stringify(b.agent.steers[0]?.params)).toContain("ask_advisor");
  b.agent.steers[0]?.answer({ outcome: "injected" });
  await b.settle();
  const snapshot = await Effect.runPromise(b.session(t.id).snapshot);
  expect(snapshot?.entries.filter((entry) => "User" in entry)).toEqual([{ User: "investigate" }]);
  expect(snapshot?.entries).toContainEqual(
    expect.objectContaining({
      Notice: expect.objectContaining({ text: expect.stringContaining("3 consecutive tool failures") }),
    }),
  );
  expect(b.db.queued(t.id)).toEqual([]);
});

// session.rs:5675: only calls that succeeded attach what they targeted, and only while GitHub tools are on.
it("live GitHub activity attaches successful targets and respects the switch", async () => {
  let github: GithubSupport | null = null;
  const h = await testHost({
    adapters: { codex: { protocol: adapterOf("codex").protocol } },
    extensions: {
      github: {
        observe: (...args) => github?.observe(...args),
        mentions: (...args) => github?.mentions(...args),
        isViewed: () => false,
        defer: () => undefined,
        refresh: () => undefined,
      },
    },
  });
  github = createAttachedGithub(h.host, { sendCleanup: () => undefined, fakeAgent: true });
  const project = await repo();
  await sh(project, "remote", "add", "origin", "git@github.com:Org/Example.git");
  const other = await repo();
  await sh(other, "remote", "add", "origin", "https://github.com/acme/docs.git");
  const { id } = h.add({ cwd: project, harness: "codex" });
  h.host.sessions
    .start(id)
    .send({ type: "send", message: { id: "m1", text: "go", attachments: [], createdAt: 0 }, steer: false });
  await vi.waitFor(() => expect(h.agents[0]?.prompts).toHaveLength(1), { timeout: 20_000 });
  const agent = h.agents[0]!;
  const start = (toolCallId: string, rawInput: object, title?: string) =>
    agent.update({ sessionUpdate: "tool_call", toolCallId, kind: "execute", status: "in_progress", title, rawInput });
  const finish = (toolCallId: string, status: string, rawOutput: object) =>
    agent.update({ sessionUpdate: "tool_call_update", toolCallId, status, rawOutput });
  const attached = () => h.host.db.attachedGithub(id).map((a) => `${a.repo ?? "."}${a.pull ? " pr " : " issue "}${a.number}`);
  // One at a time: attaching reads the repository's remotes, so two could finish out of order.
  const attaches = async (count: number) => vi.waitFor(() => expect(attached()).toHaveLength(count), { timeout: 20_000 });

  start("1", { cmd: "gh pr create --title test" });
  finish("1", "completed", { stdout: "https://github.com/org/example/pull/42\n" });
  await attaches(1);
  start("2", { cmd: "gh pr checks 42" });
  finish("2", "completed", { stdout: "" });
  start("3", { cmd: "gh issue view 99" });
  finish("3", "failed", { stdout: "" });
  start("4", { cmd: "gh issue list" });
  finish("4", "completed", { stdout: "https://github.com/org/example/issues/78" });
  start(
    "5",
    { server: "codex_apps", tool: "github_create_issue", arguments: { repository_full_name: "Other/Repo" } },
    "mcp.codex_apps.github_create_issue",
  );
  finish("5", "completed", { structuredContent: { number: 19 } });
  await attaches(2);
  start("dir", { cmd: "gh issue view 8", workdir: other });
  finish("dir", "completed", { stdout: "" });
  await attaches(3);
  await sh(project, "remote", "add", "upstream", "git@github.com:Upstream/Example.git");
  start("fork", { cmd: "gh pr view 9 --repo Org/Example" });
  finish("fork", "completed", { stdout: "" });
  await attaches(4);
  h.host.settings.set([["m4code_tools_off", ["github"]]], false);
  start("6", { cmd: "gh issue view 71" });
  finish("6", "completed", { stdout: "" });
  await new Promise((done) => setTimeout(done, 500));
  expect(attached()).toEqual([". pr 42", "Other/Repo issue 19", "acme/docs issue 8", "Org/Example pr 9"]);
  await closeTestHosts();
}, 60_000);
