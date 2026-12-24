import { Effect } from "effect";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";

import { recover } from "../compose.ts";

import type { Adapter } from "../harness/adapter.ts";
import { makeBench, type PlayedAgent, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "./bench.ts";
import type { ReviewRequest, ReviewResult, ReviewSupport, SessionHost } from "./ports.ts";

/** The session's side of completion review, with a reviewer the test plays. */

const RULES = "REVIEW RULES";

interface Run {
  readonly request: ReviewRequest;
  readonly finish: (result: ReviewResult) => void;
  interrupted: boolean;
}

type Made = ReturnType<typeof makeBench>;
const benches: Made[] = [];
afterEach(async () => {
  for (const made of benches.splice(0)) await made.close();
});
beforeAll(warmBench, WARM_BENCH_TIMEOUT);

function setup({ on = true, adapter = testAdapter("claude"), override = {} as Partial<SessionHost> } = {}) {
  const runs: Run[] = [];
  const switched = { on };
  const review: ReviewSupport = {
    on: () => switched.on,
    rules: RULES,
    run: (request) =>
      Effect.callback<ReviewResult>((resume) => {
        const run: Run = { request, finish: (result) => resume(Effect.succeed(result)), interrupted: false };
        runs.push(run);
        return Effect.sync(() => {
          run.interrupted = true;
        });
      }),
  };
  const b = makeBench(adapter as Adapter, { review, ...override });
  benches.push(b);
  const thread = b.add();
  const answer = async (words = "done", index = b.agent.prompts.length - 1) => {
    b.agent.says(words);
    b.agent.prompts[index]?.answer({ stopReason: "end_turn" });
    await b.settle();
  };
  /** A request the agent has finished. */
  const ask = async (words = "add the feature", rest: Parameters<Made["send"]>[2] = {}) => {
    b.send(thread.id, words, rest);
    await b.settle();
    await answer();
  };
  const finish = async (result: ReviewResult) => {
    runs.at(-1)?.finish(result);
    await b.settle();
  };
  const notices = () => b.entries(thread.id).flatMap((entry) => ("Notice" in entry ? [entry.Notice] : []));
  const users = () => b.entries(thread.id).flatMap((entry) => ("User" in entry ? [entry.User] : []));
  const finished = () => b.notified.filter((news) => news.kind === "finished").length;
  return { b, thread, runs, switched, ask, answer, finish, notices, users, finished, status: () => b.status(thread.id) };
}

const APPROVED: ReviewResult = { kind: "approved", reviewer: "Codex", checksFailed: false };
const CHANGES: ReviewResult = {
  kind: "changes",
  reviewer: "Codex",
  findings: "### Required Fixes\n- off by one",
  count: 1,
  followUp: "[m4code notice] Completion review. Fix it.",
};
const report = (id: string) => ({ type: "reportLive" as const, message: { id, text: "[m4code notice] Subagent x reported back", attachments: [], createdAt: 0 }, notice: null });

describe("with review off", () => {
  it("changes nothing: no reviewer, no rules, finished at once", async () => {
    const t = setup({ on: false });
    await t.ask();
    expect(t.runs).toEqual([]);
    expect(t.b.agent.promptText(0)).not.toContain(RULES);
    expect(t.status()).toBe("idle");
    expect(t.finished()).toBe(1);
    expect(t.notices()).toEqual([]);
  });
});

describe("a finished request", () => {
  it("is reviewed while the session still reads as working, and finishes once after it", async () => {
    const t = setup();
    await t.ask("add the feature");
    expect(t.runs.map((run) => run.request)).toMatchObject([{ base: "refs/test", folder: "/repo", request: "add the feature" }]);
    expect(t.status()).toBe("working");
    expect(t.finished()).toBe(0);
    t.runs[0]?.request.started("child", "Codex");
    await t.b.settle();
    expect(t.notices()).toEqual([{ text: "Reviewing the changes (Codex)...", error: false, event: { kind: "Review", active: true }, threadId: "child" }]);
    await t.finish(APPROVED);
    expect(t.notices()).toEqual([{ text: "Completion review (Codex): approved.", error: false, event: { kind: "Review", active: false }, threadId: "child" }]);
    expect(t.status()).toBe("idle");
    expect(t.finished()).toBe(1);
  });

  it("says so when it was approved with the last check failing", async () => {
    const t = setup();
    await t.ask();
    await t.finish({ ...APPROVED, checksFailed: true });
    expect(t.notices()[0]?.text).toBe("Completion review (Codex): approved, though the last check failed.");
  });

  it("tells the agent the rules once, outside the user's message", async () => {
    const t = setup();
    await t.ask("first");
    await t.finish(APPROVED);
    await t.ask("second");
    expect(t.b.agent.promptText(0)).toContain(`m4code: ${RULES}`);
    expect(t.b.agent.promptText(1)).not.toContain(RULES);
    expect(t.users()).toEqual(["first", "second"]);
  });

  it("tells the rules again once the context was emptied", async () => {
    const t = setup();
    await t.ask("first");
    await t.finish(APPROVED);
    await t.ask("/clear");
    await t.ask("second");
    expect(t.b.agent.promptText(2)).toContain(RULES);
  });

  it("sends the agent one follow-up, unseen as the user's, and reviews no second time", async () => {
    const t = setup();
    await t.ask();
    await t.finish(CHANGES);
    expect(t.b.agent.prompts).toHaveLength(2);
    expect(t.b.agent.promptText(1)).toContain("Completion review. Fix it.");
    expect(t.users()).toEqual(["add the feature"]);
    expect(t.status()).toBe("working");
    expect(t.finished()).toBe(0);
    await t.answer("fixed");
    expect(t.runs).toHaveLength(1);
    expect(t.b.agent.prompts).toHaveLength(2);
    expect(t.status()).toBe("idle");
    expect(t.finished()).toBe(1);
    expect(t.notices().map((notice) => notice.text)).toEqual([
      "Completion review (Codex): changes requested, 1 fix. Sent to the agent; its fixes are not reviewed again.\n\n### Required Fixes\n- off by one",
    ]);
  });

  it.each<[ReviewResult, string]>([
    [{ kind: "incomplete", reviewer: "Codex", reason: "the reviewer gave an empty answer" }, "Completion review (Codex) is incomplete: the reviewer gave an empty answer."],
    [{ kind: "incomplete", reviewer: null, reason: "No time." }, "Completion review is incomplete: No time."],
    [{ kind: "skipped", reason: "No eligible worker model with remaining quota." }, "Completion review skipped: No eligible worker model with remaining quota."],
  ])("never sends %o to the agent", async (result, words) => {
    const t = setup();
    await t.ask();
    await t.finish(result);
    expect(t.notices().map((notice) => notice.text)).toEqual([words]);
    expect(t.b.agent.prompts).toHaveLength(1);
    expect(t.status()).toBe("idle");
    expect(t.finished()).toBe(1);
  });

  it("is not mentioned when there is nothing worth one, and what comes later is still looked at", async () => {
    const t = setup();
    await t.ask();
    await t.finish({ kind: "nothing" });
    expect(t.notices()).toEqual([]);
    expect(t.finished()).toBe(1);
    t.b.session(t.thread.id).send(report("report:1"));
    await t.b.settle();
    await t.answer();
    expect(t.runs.map((run) => run.request.request)).toEqual(["add the feature", "add the feature"]);
  });
});

describe("while the review runs", () => {
  it("a message ends it at once and goes first, and starts a review of its own", async () => {
    const t = setup();
    await t.ask("first");
    t.runs[0]?.request.started("child", "Codex");
    await t.b.settle();
    t.b.send(t.thread.id, "second");
    await t.b.settle();
    expect(t.runs[0]?.interrupted).toBe(true);
    expect(t.b.agent.promptText(1)).toMatch(/^second/);
    expect(t.notices()).toEqual([
      { text: "Completion review is incomplete: a new message came in.", error: false, event: { kind: "Review", active: false }, threadId: "child" },
    ]);
    expect(t.finished()).toBe(0);
    // A verdict that arrives now is nobody's.
    t.runs[0]?.finish(CHANGES);
    await t.answer();
    expect(t.b.agent.prompts).toHaveLength(2);
    expect(t.runs[1]?.request.request).toBe("second");
  });

  it("Stop ends it, with nothing announced and no review later", async () => {
    const t = setup();
    await t.ask();
    t.b.session(t.thread.id).send({ type: "interrupt" });
    await t.b.settle();
    expect(t.runs[0]?.interrupted).toBe(true);
    expect(t.status()).toBe("idle");
    expect(t.finished()).toBe(0);
    expect(t.notices().map((notice) => notice.text)).toEqual(["Completion review is incomplete: you stopped it."]);
    t.b.session(t.thread.id).send(report("report:2"));
    await t.b.settle();
    await t.answer();
    expect(t.runs).toHaveLength(1);
  });

  it.each<[string, Parameters<ReturnType<Made["session"]>["send"]>[0], string]>([
    ["a compaction", { type: "compact" }, "the context was compacted"],
    ["work handed back", { type: "release", message: { id: "m", text: "go on", attachments: [], createdAt: 0 } }, "a new message came in"],
  ])("%s ends it", async (_what, command, why) => {
    const t = setup();
    await t.ask();
    t.b.session(t.thread.id).send(command);
    await t.b.settle();
    expect(t.runs[0]?.interrupted).toBe(true);
    expect(t.notices().map((notice) => notice.text)).toContain(`Completion review is incomplete: ${why}.`);
  });

  it("a rewind ends it, leaving nothing of it behind", async () => {
    const t = setup();
    await t.ask();
    t.b.session(t.thread.id).send({ type: "truncate", length: 1 });
    await t.b.settle();
    expect(t.runs[0]?.interrupted).toBe(true);
    expect(t.b.entries(t.thread.id)).toEqual([{ User: "add the feature" }]);
    expect(t.finished()).toBe(0);
  });

  it("closing the session ends it and leaves it stopped", async () => {
    const t = setup();
    await t.ask();
    await Effect.runPromise(t.b.session(t.thread.id).stop());
    await t.b.settle();
    expect(t.runs[0]?.interrupted).toBe(true);
    expect(t.status()).toBe("stopped");
    expect(t.notices().map((notice) => notice.text)).toEqual(["Completion review is incomplete: the session closed."]);
  });

  it("the session is not idle enough to stop", async () => {
    const t = setup();
    await t.ask();
    expect(await Effect.runPromise(t.b.session(t.thread.id).stopIfIdle)).toBe(false);
    expect(t.runs[0]?.interrupted).toBe(false);
  });

  it("a report that wakes the agent ends it, and the request is reviewed again when the agent is done", async () => {
    const t = setup();
    await t.ask();
    t.b.session(t.thread.id).send(report("report:3"));
    await t.b.settle();
    expect(t.runs[0]?.interrupted).toBe(true);
    expect(t.b.agent.prompts).toHaveLength(2);
    await t.answer();
    expect(t.runs.map((run) => run.request.request)).toEqual(["add the feature", "add the feature"]);
    await t.finish(APPROVED);
    expect(t.finished()).toBe(1);
  });

  it("a background check's result ends it, and the same request is reviewed afterwards", async () => {
    const t = setup();
    await t.ask();
    t.b.send(t.thread.id, "Result of run_check: ok", { origin: { kind: "check" } });
    await t.b.settle();
    expect(t.notices().map((notice) => notice.text)).toEqual(["Completion review is incomplete: the agent went back to work."]);
    await t.answer();
    expect(t.runs.map((run) => run.request.request)).toEqual(["add the feature", "add the feature"]);
  });

  it("work the agent takes up on its own ends it", async () => {
    const t = setup({ adapter: testAdapter("claude", {}, { worksUnprompted: true }) });
    await t.ask();
    t.b.agent.says("The background command finished.");
    await t.b.settle();
    expect(t.runs[0]?.interrupted).toBe(true);
    expect(t.status()).toBe("working");
  });
});

describe("no review", () => {
  const plain = async (t: ReturnType<typeof setup>) => {
    expect(t.runs).toEqual([]);
    expect(t.notices().filter((notice) => notice.event?.kind === "Review")).toEqual([]);
  };

  it("of a turn that was stopped", async () => {
    const t = setup();
    t.b.send(t.thread.id, "go");
    await t.b.settle();
    t.b.session(t.thread.id).send({ type: "interrupt" });
    t.b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
    await t.b.settle();
    await plain(t);
  });

  it("of a turn that was stopped, nor later of what it was asked", async () => {
    const t = setup();
    t.b.send(t.thread.id, "go");
    await t.b.settle();
    t.b.session(t.thread.id).send({ type: "interrupt" });
    t.b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
    await t.b.settle();
    t.b.session(t.thread.id).send(report("report:6"));
    await t.b.settle();
    await t.answer();
    await plain(t);
  });

  it("of a turn the agent cut short", async () => {
    const t = setup();
    t.b.send(t.thread.id, "go");
    await t.b.settle();
    t.b.agent.prompts[0]?.answer({ stopReason: "max_tokens" });
    await t.b.settle();
    await plain(t);
  });

  it("after a compaction, of a request already looked at", async () => {
    const t = setup();
    await t.ask();
    await t.finish({ kind: "nothing" });
    t.b.session(t.thread.id).send({ type: "compact" });
    await t.b.settle();
    await t.answer();
    expect(t.runs).toHaveLength(1);
  });

  it("of a turn that failed, nor later of what it was asked", async () => {
    const t = setup();
    t.b.send(t.thread.id, "go");
    await t.b.settle();
    t.b.agent.prompts[0]?.refuse("broke");
    await t.b.settle();
    t.b.session(t.thread.id).send(report("report:4"));
    await t.b.settle();
    await t.answer();
    await plain(t);
  });

  it("of a turn that hit the limit, but of the request once it was carried on", async () => {
    const t = setup();
    t.b.send(t.thread.id, "go");
    await t.b.settle();
    t.b.agent.prompts[0]?.refuse("You've hit your usage limit");
    await t.b.settle();
    await plain(t);
    await t.ask("Continue.", { origin: { kind: "limitResume" } });
    expect(t.runs.map((run) => run.request.request)).toEqual(["go"]);
  });

  it("with a message waiting, only of the last request", async () => {
    const t = setup();
    t.b.send(t.thread.id, "first");
    await t.b.settle();
    t.b.send(t.thread.id, "second");
    await t.b.settle();
    await t.answer();
    await t.answer();
    expect(t.runs.map((run) => run.request.request)).toEqual(["second"]);
  });

  it("with a question open", async () => {
    const t = setup();
    t.b.send(t.thread.id, "go");
    await t.b.settle();
    t.b.session(t.thread.id).send({ type: "ask", shown: { kind: "question", id: "q", title: "Which?", fields: [] }, asker: { kind: "message" } });
    await t.b.settle();
    await t.answer();
    await plain(t);
    expect(t.status()).toBe("needsYou");
  });

  it("while a subagent of its own still works", async () => {
    const t = setup();
    const child = t.b.add({ parentId: t.thread.id, status: "working" });
    await t.ask();
    await plain(t);
    t.b.db.setStatus(child.id, "idle", null, false);
    t.b.session(t.thread.id).send(report("report:5"));
    await t.b.settle();
    await t.answer();
    expect(t.runs.map((run) => run.request.request)).toEqual(["add the feature"]);
  });

  it.each([
    ["read-only", { permission: "read-only" as const }],
    ["plan mode", { permission: null }],
  ])("in a %s session, which hears no rules either", async (name, rest) => {
    const t = setup();
    const thread = t.b.add(rest);
    t.b.onConnect = (agent: PlayedAgent) => {
      if (name === "plan mode") agent.replies["session/new"] = { sessionId: "s1", modes: { currentModeId: "plan", availableModes: [{ id: "plan", name: "Plan" }] } };
    };
    t.b.send(thread.id, "go");
    await t.b.settle();
    await t.answer();
    expect(t.runs).toEqual([]);
    expect(t.b.agent.promptText(0)).not.toContain(RULES);
  });

  it("of a message from another session", async () => {
    const t = setup();
    await t.ask("do it", { origin: { kind: "session", id: "other", title: "Other" } });
    await plain(t);
  });

  it("of a slash command", async () => {
    const t = setup();
    await t.ask("/deploy");
    await plain(t);
  });

  it("without a snapshot to compare with, as outside git", async () => {
    const t = setup({
      override: {
        workspace: {
          checkpoint: () => Effect.succeed(null),
          mainCheckout: (cwd) => Effect.succeed(cwd),
          isSameFolder: (a, b) => a === b,
          attachment: () => Effect.succeed(null),
          cancelChecks: () => undefined,
        },
      },
    });
    await t.ask();
    await plain(t);
  });

  it("while work waits to move the session", async () => {
    const holds = { held: false };
    const t = setup({ override: { queue: { held: () => holds.held, release: () => undefined, clear: () => undefined, noteSend: () => undefined } } });
    t.b.send(t.thread.id, "go");
    await t.b.settle();
    holds.held = true;
    await t.answer();
    await plain(t);
  });
});

describe("a steered message", () => {
  it("adds to the request under review", async () => {
    const t = setup();
    t.b.send(t.thread.id, "build it");
    await t.b.settle();
    t.b.send(t.thread.id, "and test it", { steer: true });
    await t.b.settle();
    t.b.agent.steers[0]?.answer({ outcome: "injected" });
    await t.b.settle();
    await t.answer();
    expect(t.runs.map((run) => run.request)).toMatchObject([{ base: "refs/test", request: "build it\n\nand test it" }]);
  });
});

describe("a session reopened", () => {
  it("settles a review its host never finished", async () => {
    const t = setup();
    const entry: Entry = { Notice: { text: "Reviewing the changes (Codex)...", error: false, event: { kind: "Review", active: true }, threadId: "child" } };
    t.b.db.saveEntries(t.thread.id, [[0, entry]], 1);
    t.b.session(t.thread.id);
    await t.b.settle();
    await Effect.runPromise(t.b.session(t.thread.id).stop());
    expect(t.notices()[0]).toMatchObject({ text: "Completion review is incomplete: the session closed before it finished.", event: { active: false } });
  });
});

describe("a host restarted mid-review", () => {
  it("stores the review as incomplete before any session is opened", () => {
    const t = setup();
    const entry: Entry = { Notice: { text: "Reviewing the changes (Codex)...", error: false, event: { kind: "Review", active: true }, threadId: "child" } };
    t.b.db.saveEntries(t.thread.id, [[0, entry]], 1);
    t.b.db.setStatus(t.thread.id, "working", null, false);
    recover(t.b.db);
    expect(t.status()).toBe("stopped");
    expect(t.notices()[0]).toMatchObject({ text: "Completion review is incomplete: the session closed before it finished.", event: { active: false }, threadId: "child" });
  });
});
