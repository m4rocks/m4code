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
  /** The queued message the host made of it, once seen waiting there for the agent to read. */
  queuedId?: string;
}

interface PendingSends {
  byThread: Record<string, PendingSend[]>;
  add: (send: Omit<PendingSend, "id" | "at">) => string;
  remove: (threadId: string, ids: string[]) => void;
  /** Notes which queued message each send became. */
  wait: (threadId: string, queuedIds: ReadonlyMap<string, string>) => void;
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
  wait: (threadId, queuedIds) =>
    set((state) => {
      const list = state.byThread[threadId];
      if (list === undefined || !list.some((send) => queuedIds.has(send.id) && send.queuedId === undefined)) return state;
      return {
        byThread: { ...state.byThread, [threadId]: list.map((send) => ({ ...send, queuedId: queuedIds.get(send.id) ?? send.queuedId })) },
      };
    }),
}));

const EMPTY: PendingSend[] = [];

export function pendingFor(threadId: string): (state: PendingSends) => PendingSend[] {
  return (state) => state.byThread[threadId] ?? EMPTY;
}

/** Where the host has a pending message: its entry's index, or `queue` once the queue dock shows it (or it is gone). */
export type Landed = number | "queue";

/**
 * Which pending messages the host has caught up with, and where: each is matched to its own user entry at or after where
 * it was sent, in order, or to a queued message with the same words. One whose words the host stored differently (an
 * agent that rewrote the echo of a mention, say) is matched, oldest first, to a user entry that came after it and that no
 * pending message claimed by its words, so it never stays beside the host's copy. The rest are still the host's to
 * show, `waiting` among them: those the host holds until the agent reads them (`isInline`), by the queued message's id.
 * They stay on screen as they are, and one that then leaves the queue with no entry was dropped.
 */
export function settledSends(
  pending: ReadonlyArray<PendingSend>,
  entries: ReadonlyArray<Entry>,
  queued: ReadonlyArray<QueuedMessage>,
  isInline: (message: QueuedMessage) => boolean = () => false,
): { settled: Map<string, Landed>; waiting: Map<string, string> } {
  const settled = new Map<string, Landed>();
  const waiting = new Map<string, string>();
  const used = new Set<number>();
  const left = [...queued];
  const claim = (send: PendingSend, matches: (text: string) => boolean): boolean => {
    for (let at = send.after; at < entries.length; at += 1) {
      const entry = entries[at]!;
      if (used.has(at) || !("User" in entry) || !matches(entry.User.trim())) continue;
      used.add(at);
      settled.set(send.id, at);
      return true;
    }
    return false;
  };
  for (const send of pending) {
    const text = send.text.trim();
    if (claim(send, (said) => said === text)) continue;
    const at = left.findIndex((message) => message.text.trim() === text);
    const [message] = at === -1 ? [] : left.splice(at, 1);
    if (message !== undefined && isInline(message)) waiting.set(send.id, message.id);
    else if (message !== undefined) settled.set(send.id, "queue");
  }
  for (const send of pending) {
    if (settled.has(send.id) || waiting.has(send.id) || claim(send, () => true)) continue;
    if (send.queuedId !== undefined) settled.set(send.id, "queue");
  }
  return { settled, waiting };
}
