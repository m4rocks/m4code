import { create } from "zustand";

import type { Entry } from "@/protocol/Entry";
import type { QueuedMessage } from "@/protocol/QueuedMessage";

/**
 * Messages the user sent that the host has not shown yet, drawn at the end of the conversation the moment they are
 * sent, as t3code draws its optimistic messages. The host adds a message to the conversation only once its session
 * takes it, which for a session whose agent is still starting can be seconds away; until then the timeline would show
 * nothing at all. A pending message gives way to the host's own entry, or to its place in the queue (which the queue
 * dock shows), as soon as either arrives, and goes away if the host refuses it.
 */

export interface PendingSend {
  id: string;
  threadId: string;
  text: string;
  /** How many entries the conversation had when it was sent: the host's entry for it comes at or after this. */
  after: number;
  at: number;
  origin?: QueuedMessage["origin"];
}

interface PendingSends {
  byThread: Record<string, PendingSend[]>;
  add: (send: Omit<PendingSend, "id" | "at">) => string;
  remove: (threadId: string, ids: string[]) => void;
}

let counter = 0;

export const usePendingSends = create<PendingSends>((set) => ({
  byThread: {},
  add: (send) => {
    counter += 1;
    const id = `pending-${Date.now()}-${counter}`;
    set((state) => ({
      byThread: {
        ...state.byThread,
        [send.threadId]: [...(state.byThread[send.threadId] ?? []), { ...send, id, at: Date.now() }],
      },
    }));
    return id;
  },
  remove: (threadId, ids) =>
    set((state) => {
      const list = state.byThread[threadId];
      if (list === undefined) return state;
      const left = list.filter((send) => !ids.includes(send.id));
      if (left.length === list.length) return state;
      const byThread = { ...state.byThread };
      if (left.length === 0) delete byThread[threadId];
      else byThread[threadId] = left;
      return { byThread };
    }),
}));

const EMPTY: PendingSend[] = [];

export function pendingFor(threadId: string): (state: PendingSends) => PendingSend[] {
  return (state) => state.byThread[threadId] ?? EMPTY;
}

/**
 * Which pending messages the host has caught up with: each is matched to its own user entry at or after where it was
 * sent, in order, or to a queued message with the same words. One whose words the host stored differently (an agent
 * that rewrote the echo of a mention, say) is matched, oldest first, to a user entry that came after it and that no
 * pending message claimed by its words, so it never stays beside the host's copy. The rest are still the host's to
 * show.
 */
export function settledSends(
  pending: ReadonlyArray<PendingSend>,
  entries: ReadonlyArray<Entry>,
  queued: ReadonlyArray<QueuedMessage>,
): Set<string> {
  const settled = new Set<string>();
  const used = new Set<number>();
  const queuedTexts = queued.map((message) => message.text.trim());
  for (const send of pending) {
    const text = send.text.trim();
    let found = -1;
    for (let at = send.after; at < entries.length; at += 1) {
      const entry = entries[at]!;
      if (!used.has(at) && "User" in entry && entry.User.trim() === text) {
        found = at;
        break;
      }
    }
    if (found !== -1) {
      used.add(found);
      settled.add(send.id);
      continue;
    }
    const inQueue = queuedTexts.indexOf(text);
    if (inQueue !== -1) {
      queuedTexts.splice(inQueue, 1);
      settled.add(send.id);
    }
  }
  for (const send of pending) {
    if (settled.has(send.id)) continue;
    for (let at = send.after; at < entries.length; at += 1) {
      if (!used.has(at) && "User" in entries[at]!) {
        used.add(at);
        settled.add(send.id);
        break;
      }
    }
  }
  return settled;
}
