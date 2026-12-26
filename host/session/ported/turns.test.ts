import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { afterEach, beforeAll, expect, it } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "../bench.ts";

const benches: ReturnType<typeof makeBench>[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
const bench = (harness: Harness = "claude") => {
  const b = makeBench(testAdapter(harness));
  benches.push(b);
  return b;
};
const message = (text: string): QueuedMessage => ({ id: randomUUID(), text, attachments: [], createdAt: 0 });
afterEach(async () => {
  for (const b of benches.splice(0)) await b.close();
});

// Read-only delegated children stay read-only across a session restart (e.g. `delegate_send` after stop).
it("read-only delegated worker keeps auto-declining permission prompts after a restart", async () => {
  const b = bench("opencode");
  const t = b.add({ harness: "opencode", permission: "read-only" });
  b.db.setThreadMeta(t.id, { mcpProfile: "readonly_worker" });
  b.send(t.id, "first pass");
  await b.settle();
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  await Effect.runPromise(b.session(t.id).stop());

  b.send(t.id, "follow-up after restart");
  await b.settle();
  b.agent.emit({
    type: "permission",
    id: 77,
    params: {
      sessionId: "s1",
      toolCall: { title: "rm -rf /tmp/x", kind: "execute" },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "decline", kind: "reject_once", name: "Decline" },
      ],
    },
  });
  await b.settle();
  expect(b.db.thread(t.id)?.status).toBe("working");
  expect(b.agent.answered).toEqual([{ id: 77, result: { outcome: { outcome: "selected", optionId: "decline" } } }]);
});

// session.rs:4173: explicit stop reasons survive a race with a completed turn.
it.each([
  [false, null, "Stopped"],
  [true, null, null],
  [false, "Timed out", "Timed out"],
  [true, "Timed out", "Timed out"],
] as const)("shutdown completed=%s reason=%s", async (completed, reason, expected) => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "scout");
  await b.settle();
  if (completed) {
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
  }
  await Effect.runPromise(b.session(t.id).stop(reason));
  expect(b.db.thread(t.id)).toMatchObject({ status: "stopped", statusReason: expected });
});

// session.rs:5002: snapshot answers with words that the save timer has not written yet.
it("snapshot flushes published words before answering without waiting for the store", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "hello");
  await b.settle();
  b.agent.says("streaming");
  await b.settle();
  expect(b.entries(t.id)).not.toContainEqual({ Agent: "streaming" });
  const snapshot = await Effect.runPromise(b.session(t.id).snapshot);
  expect(snapshot?.entries).toContainEqual({ Agent: "streaming" });
  expect(snapshot?.origins.at(-1)).toBeNull();
  expect(b.published).toContainEqual(expect.objectContaining({ type: "entry", entry: { Agent: "streaming" } }));
});

// session.rs:5120: there is no externally visible idle gap between queued turns.
it("queued turns start without publishing idle or sending a finished notification", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  b.published.length = 0;
  b.send(t.id, "second");
  await b.settle();
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.agent.promptText(1)).toBe("second");
  expect(b.statuses(t.id)).not.toContain("idle");
  expect(b.notified).toEqual([]);
});

// session.rs:5149: both streamed and error-only usage refusals become limited turns.
const limit =
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 5:18 PM.";
it.each([
  [true, "Internal error"],
  [true, limit],
  [false, limit],
] as const)("Codex limit streamed=%s reason=%s", async (streamed, reason) => {
  const b = bench("codex");
  const t = b.add({ harness: "codex" });
  b.send(t.id, "fix the tests");
  await b.settle();
  if (streamed) b.agent.says(`${limit}\n\n`);
  b.agent.prompts[0]?.refuse(reason);
  await b.settle();
  expect(b.db.thread(t.id)).toMatchObject({ status: "limited", statusReason: limit });
  expect(b.entries(t.id).some((entry) => "Agent" in entry)).toBe(false);
  await Effect.runPromise(b.session(t.id).stop());
  expect(b.status(t.id)).toBe("limited");
});

// session.rs:5179: opening the adapter is recorded inside the turn.
it("adapter startup follows the user message as a completed tool call", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "hello");
  await b.settle();
  expect(b.entries(t.id).slice(0, 2)).toMatchObject([
    { User: "hello" },
    { Tool: { title: "Starting Claude Code", status: "Done" } },
  ]);
});

// session.rs:5279: a slash command cannot enter the live steering channel.
it("slash commands queue even when steer is requested", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  b.send(t.id, "/compact", { steer: true });
  await b.settle();
  expect(b.agent.steers).toHaveLength(0);
  expect(b.db.queued(t.id)).toMatchObject([{ text: "/compact" }]);
});

// session.rs:4946: cancellation belongs only to the session being stopped.
it("interrupt cancels checks only for its own session", async () => {
  const b = bench();
  const a = b.add();
  const c = b.add();
  b.send(a.id, "first");
  b.send(c.id, "second");
  await b.settle();
  b.calls.length = 0;
  b.session(a.id).send({ type: "interrupt" });
  await b.settle();
  expect(b.calls).toContain(`cancelChecks ${a.id}`);
  expect(b.calls).not.toContain(`cancelChecks ${c.id}`);
  expect(b.status(c.id)).toBe("working");
});

// session.rs:5070: only the cleanup turn's own success lets a session close.
it.each(["end_turn", "cancelled", "max_tokens", "refusal"])("cleanup requires its own successful turn: %s", async (stop) => {
  const b = bench();
  const t = b.add();
  b.db.attachGithub(t.id, { pull: true, number: 7 });
  expect(b.db.advanceCleanup(t.id, null, "pending")).toBe(false);
  b.db.setGithubStatus(t.id, null, true, 7, "Change", "open");
  b.db.setGithubStatus(t.id, null, true, 7, "Change", "merged");
  expect(b.db.advanceCleanup(t.id, null, "pending")).toBe(true);
  const prompt: QueuedMessage = { ...message("clean up"), origin: { kind: "githubCleanup" } };

  b.settings.auto_close_github = false;
  b.session(t.id).send({ type: "send", message: prompt, steer: false });
  await b.settle();
  expect(b.agents.flatMap((agent) => agent.prompts)).toEqual([]);

  b.settings.auto_close_github = true;
  expect(b.db.advanceCleanup(t.id, "pending", "pending")).toBe(true);
  b.session(t.id).send({ type: "send", message: prompt, steer: false });
  await b.settle();
  expect(b.db.githubCleanup(t.id)).toBe("running");
  b.agent.prompts[0]?.answer({ stopReason: stop });
  await b.settle();
  expect(b.db.githubCleanup(t.id)).toBe(stop === "end_turn" ? "ready" : "running");
  expect(b.db.thread(t.id)?.closedAt).toBe(null);
});
