import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { afterEach, beforeAll, expect, it } from "vite-plus/test";

import type { QueuedMessage } from "@/protocol/QueuedMessage";
import { OneShot } from "../../base/one-shot.ts";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "../bench.ts";
import { queueStopped, rememberOpening, requeueUnsent } from "../queue-state.ts";

const benches: ReturnType<typeof makeBench>[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
const message = (text: string): QueuedMessage => ({ id: randomUUID(), text, attachments: [], createdAt: 0 });
const bench = () => {
  let held = false;
  const b = makeBench(testAdapter("claude", {}, { liveSteering: () => "followUp" }), {
    queue: {
      held: () => held,
      release: () => {
        held = false;
      },
      clear: () => {
        held = false;
      },
      noteSend: () => {},
    },
  });
  benches.push(b);
  return {
    b,
    hold: () => {
      held = true;
    },
    held: () => held,
  };
};
afterEach(async () => {
  for (const b of benches.splice(0)) await b.close();
});

// session.rs:4714: a failed setup leaves its unsent message in the store.
it("a message stays queued until an agent can accept it", async () => {
  const { b } = bench();
  b.onConnect = (agent) => {
    agent.replies["session/new"] = new Error("cannot start");
  };
  const t = b.add();
  const m = b.send(t.id, "hello");
  await b.settle();
  expect(b.db.queued(t.id).map((queued) => queued.id)).toEqual([m.id]);
  expect(b.entries(t.id)).not.toContainEqual({ User: "hello" });
});

// session.rs:4735,4760: shutdown drains accepted commands, and refuses later ones.
it("a dying actor preserves accepted sends and removals, but discards conditional cleanup", async () => {
  const { b } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  const s = b.session(t.id);
  const removed = message("removed");
  b.db.enqueue(t.id, removed);
  const late = message("late");
  expect(s.send({ type: "send", message: { ...message("cleanup"), origin: { kind: "githubCleanup" } }, steer: false })).toBe(
    true,
  );
  expect(s.send({ type: "send", message: late, steer: false })).toBe(true);
  s.send({ type: "removeQueued", id: removed.id });
  s.send({ type: "stop", reason: null });
  await Effect.runPromise(s.ended);
  expect(b.db.queued(t.id).map((queued) => queued.id)).toEqual([late.id]);
  expect(s.send({ type: "send", message: message("too late"), steer: false })).toBe(false);
});

// session.rs:4781: a release drained during shutdown still lifts its hold and prepends its message.
it("shutdown retains a release that it never ran", async () => {
  const { b, hold, held } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  const waiting = b.send(t.id, "waiting");
  await b.settle();
  hold();
  const s = b.session(t.id);
  s.send({ type: "release", message: message("carried over") });
  s.send({ type: "stop", reason: null });
  await Effect.runPromise(s.ended);
  expect(held()).toBe(false);
  expect(b.db.queued(t.id).map((queued) => queued.text)).toEqual(["carried over", waiting.text]);
});

// session.rs:4793,4834: stopping holds pending work even when the prompt fails.
it.each([false, true])("stop holds queued work after error=%s", async (failure) => {
  const { b } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  b.send(t.id, "second");
  b.session(t.id).send({ type: "interrupt" });
  await b.settle();
  if (failure) b.agent.prompts[0]?.refuse("Request cancelled");
  else b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
  await b.settle();
  expect(b.agent.prompts).toHaveLength(1);
  expect(b.db.queued(t.id)).toMatchObject([{ text: "second" }]);
  expect(queueStopped(b.db, t.id)).toBe(true);
  b.send(t.id, "third");
  await b.settle();
  expect(queueStopped(b.db, t.id)).toBe(false);
  expect(b.agent.promptText(1)).toBe("second");
});

// session.rs:4821: a harness handoff can never become input to the old agent.
it.each(["end_turn", "failed"])("handoff waits for the current turn: %s", async (stop) => {
  const { b } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  const next = b.send(t.id, "second", { handoff: { harness: "codex", model: null, effort: null } });
  await b.settle();
  expect(b.calls).not.toContain(`handoff ${t.id} ${next.id}`);
  if (stop === "failed") b.agent.prompts[0]?.refuse("oops");
  else b.agent.prompts[0]?.answer({ stopReason: stop });
  await b.settle();
  expect(b.calls).toContain(`handoff ${t.id} ${next.id}`);
  expect(b.entries(t.id)).not.toContainEqual({ User: "second" });
});

// session.rs:4857: duplicate stored handoffs and withdrawn messages do not resurrect.
it("stored handoffs enter once and stay withdrawn", async () => {
  const { b } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  const next = b.send(t.id, "second", { handoff: { harness: "codex", model: null, effort: null } });
  const s = b.session(t.id);
  s.send({ type: "send", message: next, steer: false });
  await b.settle();
  expect(b.db.queued(t.id)).toHaveLength(1);
  s.send({ type: "removeQueued", id: next.id });
  s.send({ type: "send", message: next, steer: false });
  await b.settle();
  expect(b.db.queued(t.id)).toEqual([]);
});

// session.rs:4871: sending a handoff now cancels the turn without counting as a user stop.
it("send queued handoff cancels the old turn without holding it as stopped", async () => {
  const { b } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  const next = b.send(t.id, "second", { handoff: { harness: "codex", model: null, effort: null } });
  b.session(t.id).send({ type: "sendQueued", id: next.id });
  await b.settle();
  expect(b.agent.cancels).toBe(1);
  b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
  await b.settle();
  expect(queueStopped(b.db, t.id)).toBe(false);
  expect(b.calls).toContain(`handoff ${t.id} ${next.id}`);
});

// session.rs:4330,4885: brief runs through a hold; only the user's interrupt stops the queue.
it.each(["interrupt", "stopBrief"] as const)("held handoff brief stopped by %s", async (type) => {
  const { b, hold } = bench();
  const t = b.add();
  hold();
  b.send(t.id, "next", { handoff: { harness: "codex", model: null, effort: null } });
  const reply = new OneShot<string>();
  b.session(t.id).send({ type: "brief", reply });
  await b.settle();
  expect(b.agent.prompts).toHaveLength(1);
  b.session(t.id).send({ type });
  await b.settle();
  b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
  await b.settle();
  expect(queueStopped(b.db, t.id)).toBe(type === "interrupt");
});

// session.rs:4902: a released message withdrawn while held stays withdrawn.
it("release cannot send a message removed while held", async () => {
  const { b, hold, held } = bench();
  const t = b.add();
  hold();
  const next = b.send(t.id, "taken back");
  const s = b.session(t.id);
  s.send({ type: "removeQueued", id: next.id });
  s.send({ type: "release", message: next });
  await b.settle();
  expect(held()).toBe(false);
  expect(b.agent.prompts).toHaveLength(0);
  expect(b.db.queued(t.id)).toEqual([]);
});

// session.rs:5100: the released message goes before the held queue.
it("held queue waits and its release goes first", async () => {
  const { b, hold, held } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  hold();
  b.send(t.id, "queued");
  await b.settle();
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.agent.prompts).toHaveLength(1);
  expect(b.status(t.id)).toBe("idle");
  b.session(t.id).send({ type: "release", message: message("continue") });
  await b.settle();
  expect(held()).toBe(false);
  expect(b.agent.promptText(1)).toBe("continue");
  expect(b.db.queued(t.id)).toMatchObject([{ text: "queued" }]);
});

it("holds a finished notification while the queue is held, and sends it when no turn follows", async () => {
  const { b, hold } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  hold();
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.notified).toEqual([]);
  b.session(t.id).send({ type: "release", message: null });
  await b.settle();
  expect(b.notified).toEqual([{ threadId: t.id, title: "New session", body: "Finished.", kind: "finished" }]);
});

// session.rs:4913: recovery is idempotent and keeps unsent input once.
it("opening recovery requeues once", () => {
  const { b } = bench();
  const t = b.add();
  const next = message("unsent");
  b.db.enqueue(t.id, next);
  rememberOpening(b.db, t.id, 0, [next.id]);
  requeueUnsent(b.db, t.id);
  requeueUnsent(b.db, t.id);
  expect(b.db.queued(t.id).map((m) => m.id)).toEqual([next.id]);
});

// session.rs:4913: a message whose turn is on record is not sent again, and one the store shows as sent comes back once.
it("a message whose turn is on record is not requeued, and one shown as sent goes back once", () => {
  const { b } = bench();
  const t = b.add();
  const lost = message("lost");
  b.db.enqueue(t.id, lost);
  b.db.setQueued(lost.id, "sent", null);
  rememberOpening(b.db, t.id, 0, [lost.id]);
  const run = b.db.startRun(t.id, "claude", null, null, null, 0);
  requeueUnsent(b.db, t.id);
  expect(b.db.queued(t.id)).toEqual([]);
  b.db.endRun(run, "interrupted", null, null);
  rememberOpening(b.db, t.id, 0, [lost.id]);
  requeueUnsent(b.db, t.id);
  requeueUnsent(b.db, t.id);
  expect(b.db.queued(t.id).map((m) => m.text)).toEqual(["lost"]);
});

// session.rs:4811: a cancelled turn must never start a pending harness handoff.
it("stop holds a queued message for another agent", async () => {
  const { b, held } = bench();
  const t = b.add();
  b.send(t.id, "first");
  await b.settle();
  const next = b.send(t.id, "second", { handoff: { harness: "codex", model: null, effort: null } });
  await b.settle();
  b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
  await b.settle();
  expect(queueStopped(b.db, t.id)).toBe(true);
  expect(held()).toBe(false);
  expect(b.calls).not.toContain(`handoff ${t.id} ${next.id}`);
  expect(b.db.queued(t.id)).toMatchObject([{ id: next.id, handoff: next.handoff }]);
});

// session.rs:4844: an interrupt during a move keeps the message even after clearing its handoff.
it("stop during a move keeps the released message waiting", async () => {
  const { b, hold, held } = bench();
  const t = b.add();
  hold();
  const next = b.send(t.id, "next", { handoff: { harness: "codex", model: null, effort: null } });
  await b.settle();
  b.session(t.id).send({ type: "interrupt" });
  b.session(t.id).send({
    type: "release",
    message: { id: next.id, text: next.text, attachments: next.attachments, createdAt: next.createdAt },
  });
  await b.settle();
  expect(held()).toBe(false);
  expect(b.agent.prompts).toHaveLength(0);
  expect(b.db.queued(t.id)).toHaveLength(1);
  expect(b.db.queued(t.id)[0]?.id).toBe(next.id);
  expect(b.db.queued(t.id)[0]?.handoff).toBeUndefined();
});
