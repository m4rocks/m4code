import { expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { QueuedMessage } from "@/protocol/QueuedMessage";

import { deliverSends, NOTHING_DELIVERED, type Delivered, type PendingSend } from "./pendingSends";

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
