import { expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { QueuedMessage } from "@/protocol/QueuedMessage";

import { deliverSends, NOTHING_DELIVERED, preSendAfter, settledSends, usePendingSends, type Delivered, type PendingSend } from "./pendingSends";
import type { OutboxRow } from "./sendOutbox";

const steer = (id: string, createdAt: number, text = "go"): QueuedMessage => ({ id, text, attachments: [], createdAt, origin: { kind: "steer" } });
const sent = (id: string, after: number, text = "go"): PendingSend => ({ id, threadId: "t", text, after, at: 1, origin: { kind: "steer" } });
const said = (text: string): Entry => ({ User: text });

/** One client's view as the host's state comes in, the way the timeline feeds each answer into the next. */
function watch() {
  let delivered: Delivered = NOTHING_DELIVERED;
  let pending: PendingSend[] = [];
  const sends = new Map<string, string>();
  return {
    send: (...more: PendingSend[]) => void (pending = [...pending, ...more]),
    /** Every bubble on screen, by its key, in order. */
    show(entries: Entry[], stamps: number[], queued: QueuedMessage[]): string[] {
      let step = deliverSends({ pending, entries, entryTimestamps: stamps, queued, delivered, isInline: () => true });
      for (let turns = 0; step.next !== delivered; turns += 1) {
        if (turns > 3) throw new Error("never settles");
        delivered = step.next;
        step = deliverSends({ pending, entries, entryTimestamps: stamps, queued, delivered, isInline: () => true });
      }
      const rows = entries.flatMap((entry, at) => ("User" in entry ? [delivered.keys.get(at)?.key ?? `user-${at}`] : []));
      const waiting = [...step.inline, ...pending.filter((send) => !step.settled.has(send.id))].map((message) => `user-${message.id}`);
      for (const [id, queuedId] of step.waiting) sends.set(id, queuedId);
      pending = pending.filter((send) => !step.settled.has(send.id)).map((send) => ({ ...send, queuedId: sends.get(send.id) }));
      return [...rows, ...waiting];
    },
  };
}

it("keeps two steers with the same words from another device apart, however their news arrives", () => {
  const [first, second] = [steer("q1", 1), steer("q2", 2)];
  for (const together of [true, false]) {
    const view = watch();
    expect(view.show([], [], [first, second])).toEqual(["user-q1", "user-q2"]);
    if (!together) expect(view.show([said("go")], [5], [first, second])).toEqual(["user-q1", "user-q2"]);
    expect(view.show([said("go")], [5], [second])).toEqual(["user-q1", "user-q2"]);
    expect(view.show([said("go"), said("go")], [5, 6], [])).toEqual(["user-q1", "user-q2"]);
  }
});

it("keeps two steers with the same words sent from here apart", () => {
  const view = watch();
  view.send(sent("a", 0), sent("b", 0));
  const both = ["user-a", "user-b"];
  expect(view.show([], [], [])).toEqual(both);
  expect(view.show([], [], [steer("q1", 1), steer("q2", 2)])).toEqual(both);
  expect(view.show([said("go")], [5], [steer("q1", 1), steer("q2", 2)])).toEqual(both);
  expect(view.show([said("go")], [5], [steer("q2", 2)])).toEqual(both);
  expect(view.show([said("go"), said("go")], [5, 6], [])).toEqual(both);
});

it("does not take a message sent again after a rewind for the one the rewind cut", () => {
  const view = watch();
  view.send(sent("a", 0));
  expect(view.show([said("go")], [5], [])).toEqual(["user-a"]);
  view.show([], [], []);
  view.send(sent("b", 0));
  expect(view.show([said("go")], [9], [])).toEqual(["user-b"]);
});

it("does not take an older message for a steer still waiting", () => {
  expect(watch().show([said("go")], [1], [steer("q1", 5)])).toEqual(["user-0", "user-q1"]);
});

it("holds a new session's first message under a provisional key until the host makes its thread", () => {
  usePendingSends.setState({ byThread: {}, starting: null });
  const key = usePendingSends.getState().begin({ text: "Build it", after: 0, harness: "claude", name: "Claude Code" });
  expect(usePendingSends.getState().starting).toEqual({ key, harness: "claude", name: "Claude Code" });
  expect(usePendingSends.getState().byThread[key]).toEqual([
    expect.objectContaining({ text: "Build it", threadId: key, after: 0 }),
  ]);

  usePendingSends.getState().land(key, "t9");
  expect(usePendingSends.getState().starting).toBeNull();
  expect(usePendingSends.getState().byThread[key]).toBeUndefined();
  expect(usePendingSends.getState().byThread.t9).toEqual([
    expect.objectContaining({ text: "Build it", threadId: "t9", after: 0 }),
  ]);
});

it("keeps a finished start from taking over Home after another new session began", () => {
  usePendingSends.setState({ byThread: {}, starting: null });
  const first = usePendingSends.getState().begin({ text: "First", after: 0, harness: "claude", name: "Claude Code" });
  usePendingSends.getState().leaveStart();
  const second = usePendingSends.getState().begin({ text: "Second", after: 0, harness: "claude", name: "Claude Code" });
  expect(usePendingSends.getState().starting?.key).toBe(second);

  usePendingSends.getState().land(first, "t1");
  expect(usePendingSends.getState().starting?.key).toBe(second);
  expect(usePendingSends.getState().byThread.t1?.[0]?.text).toBe("First");

  usePendingSends.getState().abandon(second);
  expect(usePendingSends.getState().starting).toBeNull();
  expect(usePendingSends.getState().byThread[second]).toBeUndefined();
});

/** A persisted offline outbox row, as boot reads it back. */
const outboxRow = (overrides: Partial<OutboxRow> = {}): OutboxRow => ({
  commandId: "cmd-1",
  hostId: "h1",
  method: "message.send",
  params: { threadId: "t1", text: "go", attachments: [], steer: false },
  threadId: "t1",
  provisionalKey: null,
  doc: null,
  files: [],
  createdAt: 1,
  attempts: 0,
  lastError: null,
  ...overrides,
});

const outboxCreate = (overrides: Partial<OutboxRow> = {}): OutboxRow =>
  outboxRow({
    commandId: "cmd-2",
    method: "threads.create",
    threadId: null,
    provisionalKey: "new:1",
    harness: "claude",
    agentName: "Claude Code",
    params: { prompt: "build it" },
    ...overrides,
  });

it("hydrates persisted outbox rows into durable bubbles and a starting view, once each", () => {
  usePendingSends.setState({ byThread: {}, starting: null });
  const rows = [outboxRow(), outboxCreate()];
  usePendingSends.getState().hydrate(rows);

  const state = usePendingSends.getState();
  expect(state.byThread.t1).toEqual([
    expect.objectContaining({ text: "go", threadId: "t1", commandId: "cmd-1", hostId: "h1", durable: true }),
  ]);
  expect(state.byThread["new:1"]).toEqual([
    expect.objectContaining({ text: "build it", commandId: "cmd-2", durable: true }),
  ]);
  expect(state.starting).toEqual(
    expect.objectContaining({ key: "new:1", name: "Claude Code", commandId: "cmd-2", hostId: "h1", durable: true }),
  );

  // Boot reading the same rows again must not draw a second bubble.
  usePendingSends.getState().hydrate(rows);
  expect(usePendingSends.getState().byThread.t1).toHaveLength(1);
  expect(usePendingSends.getState().byThread["new:1"]).toHaveLength(1);
});

it("markDispatched flips a durable send over to normal settlement and clears its error", () => {
  usePendingSends.setState({ byThread: {}, starting: null });
  usePendingSends.getState().hydrate([outboxRow(), outboxCreate()]);
  usePendingSends.getState().markError("cmd-1", "Device disconnected.");
  expect(usePendingSends.getState().byThread.t1?.[0]).toEqual(
    expect.objectContaining({ durable: true, failed: "Device disconnected." }),
  );

  usePendingSends.getState().markDispatched("cmd-1", 3);
  expect(usePendingSends.getState().byThread.t1?.[0]).toEqual(
    expect.objectContaining({ durable: false, failed: null, after: 3 }),
  );
  // The starting view flips too, and a second dispatch changes nothing.
  usePendingSends.getState().markDispatched("cmd-2");
  expect(usePendingSends.getState().starting).toEqual(expect.objectContaining({ durable: false }));
  const once = usePendingSends.getState().byThread.t1;
  usePendingSends.getState().markDispatched("cmd-1", 9);
  expect(usePendingSends.getState().byThread.t1).toBe(once);
});

it("markError records the last transient error, and removeByCommandId drops the send and its starting view", () => {
  usePendingSends.setState({ byThread: {}, starting: null });
  usePendingSends.getState().hydrate([outboxRow(), outboxCreate()]);

  usePendingSends.getState().markError("cmd-1", "Device disconnected.");
  expect(usePendingSends.getState().byThread.t1?.[0]?.failed).toBe("Device disconnected.");
  // An error for a command nobody holds changes nothing.
  const before = usePendingSends.getState().byThread;
  usePendingSends.getState().markError("cmd-unknown", "x");
  expect(usePendingSends.getState().byThread).toBe(before);

  usePendingSends.getState().removeByCommandId("cmd-2");
  expect(usePendingSends.getState().starting).toBeNull();
  expect(usePendingSends.getState().byThread["new:1"]).toBeUndefined();
  expect(usePendingSends.getState().byThread.t1).toHaveLength(1);

  usePendingSends.getState().removeByCommandId("cmd-1");
  expect(usePendingSends.getState().byThread.t1).toBeUndefined();
});

it("never settles a durable send against an older identical message until markDispatched runs", () => {
  usePendingSends.setState({ byThread: {}, starting: null });
  usePendingSends.getState().hydrate([outboxRow()]);
  const durable = usePendingSends.getState().byThread.t1!;
  // The conversation already holds an older message with the same words: the queued send must not claim it.
  expect(settledSends(durable, [said("go")], []).settled.size).toBe(0);

  usePendingSends.getState().markDispatched("cmd-1");
  const dispatched = usePendingSends.getState().byThread.t1!;
  expect(dispatched[0]?.durable).toBe(false);
  const { settled } = settledSends(dispatched, [said("go")], []);
  expect(settled.get(dispatched[0]!.id)).toBe(0);
});

it("markDispatched with after moves a hydrated send past the entries the conversation held", () => {
  usePendingSends.setState({ byThread: {}, starting: null });
  usePendingSends.getState().hydrate([outboxRow()]);
  // The conversation holds two older messages with the same words; the host accepted the send with them present.
  usePendingSends.getState().markDispatched("cmd-1", 2);
  const dispatched = usePendingSends.getState().byThread.t1!;
  expect(dispatched[0]).toEqual(expect.objectContaining({ durable: false, after: 2 }));
  // Settlement starts after those entries, so neither older identical message is claimed.
  expect(settledSends(dispatched, [said("go"), said("go")], []).settled.size).toBe(0);
});

it("markDispatched never lowers a send's after to an earlier position", () => {
  usePendingSends.setState({ byThread: {}, starting: null });
  // A send made with the conversation already three entries long, still waiting on the host.
  usePendingSends.getState().add({ threadId: "t1", text: "go", after: 3, commandId: "cmd-9", hostId: "h1", durable: true });
  usePendingSends.getState().markDispatched("cmd-9", 1);
  expect(usePendingSends.getState().byThread.t1?.[0]).toEqual(expect.objectContaining({ durable: false, after: 3 }));
});

it("preSendAfter captures entries.length on the first attempt and stops before matching entries on retries", () => {
  const entries: Entry[] = [said("old"), said("go"), { Agent: "done" }];
  // First attempt: the host has never seen this commandId, so every existing entry predates it.
  expect(preSendAfter({ threadId: "t1", attempts: 0, createdAt: 1000 }, entries, [100, 1005, 1020])).toBe(3);
  // Retry after a lost ack: entry 1 arrived at or after createdAt, so after must not jump past it.
  expect(preSendAfter({ threadId: "t1", attempts: 1, createdAt: 1000 }, entries, [100, 1005, 1020])).toBe(1);
  // Retry when the running session's new entry has no persisted timestamp yet: stop before it.
  expect(preSendAfter({ threadId: "t1", attempts: 1, createdAt: 1000 }, entries, [100, null, null])).toBe(1);
  // Retry with no timestamp array at all: leave a live send's existing `after` untouched.
  expect(preSendAfter({ threadId: "t1", attempts: 1, createdAt: 1000 }, entries, null)).toBeUndefined();
});

it("settles a durable steer whose queued message already landed before markDispatched ran, without letting a second steer steal it", () => {
  let delivered: Delivered = NOTHING_DELIVERED;
  let pending: PendingSend[] = [
    { id: "p1", threadId: "t", text: "go", after: 0, at: 1, origin: { kind: "steer" }, commandId: "c1", durable: true },
  ];
  const step = (entries: Entry[], stamps: number[], queued: QueuedMessage[]) => {
    let result = deliverSends({ pending, entries, entryTimestamps: stamps, queued, delivered, isInline: () => true });
    for (let turns = 0; result.next !== delivered; turns += 1) {
      if (turns > 3) throw new Error("never settles");
      delivered = result.next;
      result = deliverSends({ pending, entries, entryTimestamps: stamps, queued, delivered, isInline: () => true });
    }
    const rows = entries.flatMap((entry, at) => ("User" in entry ? [delivered.keys.get(at)?.key ?? `user-${at}`] : []));
    const waiting = [...result.inline, ...pending.filter((send) => !result.settled.has(send.id))].map((message) => `user-${message.id}`);
    pending = pending.filter((send) => !result.settled.has(send.id));
    return [...rows, ...waiting];
  };

  // While p1 is still durable (e.g. removeOutbox in flight), the host queues q1 and the agent reads it into entry 0.
  step([], [], [steer("q1", 2)]);
  step([said("go")], [5], []);

  // Now markDispatched flips p1 to non-durable: p1 must settle against entry 0 instead of sticking as a duplicate.
  pending = pending.map((send) => ({ ...send, durable: false }));
  expect(step([said("go")], [5], [])).toEqual(["user-q1"]);
  expect(pending).toEqual([]);

  // A second identical steer sent afterwards must not claim entry 0 now that p1 claimed it.
  pending = [{ id: "p2", threadId: "t", text: "go", after: 0, at: 6, origin: { kind: "steer" }, durable: false }];
  expect(step([said("go")], [5], [])).toEqual(["user-q1", "user-p2"]);
});

it("updates delivered state when only a key or queue stamp changes at the same positions", () => {
  const entries: Entry[] = [said("go")];
  const stamps = [10];
  const pending: PendingSend[] = [sent("p1", 0)];
  const keyDelivered: Delivered = {
    keys: new Map([[0, { key: "user-p1", stamp: 5, owner: "p1" }]]),
    queue: new Map(),
    seen: [],
  };
  const keyResult = deliverSends({ pending, entries, entryTimestamps: stamps, queued: [], delivered: keyDelivered, isInline: () => false });
  expect(keyResult.next).not.toBe(keyDelivered);
  expect(keyResult.next.keys.get(0)?.stamp).toBe(10);

  const queued = [steer("q1", 1)];
  const queueDelivered: Delivered = {
    keys: new Map([[0, { key: "user-q1", stamp: 10 }]]),
    queue: new Map([[0, { id: "q1", stamp: 5 }]]),
    seen: queued,
  };
  const queueResult = deliverSends({ pending: [], entries, entryTimestamps: stamps, queued, delivered: queueDelivered, isInline: () => false });
  expect(queueResult.next).not.toBe(queueDelivered);
  expect(queueResult.next.queue.get(0)).toEqual({ id: "q1", stamp: 10 });
});
