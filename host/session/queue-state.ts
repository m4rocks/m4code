import type { QueuedMessage } from "@/protocol/QueuedMessage";

import { at, count, list, text } from "../base/json.ts";
import type { Db } from "../store/db.ts";

/** What a thread remembers about its queue across restarts, in its own metadata. */

const QUEUE_STOPPED = "queueStopped";
/** The turn being opened: the entry it starts at and the queued messages it takes. Kept from the moment they leave the
 * queue until the turn is on record, as the checkpoint in between can take seconds. */
const OPENING = "openingTurn";

/** Whether the user stopped this session with messages still waiting: they stay in the queue, across a restart too,
 * until the user sends something. */
export function queueStopped(db: Db, threadId: string): boolean {
  return db.threadMeta(threadId)[QUEUE_STOPPED] === true;
}

export function setQueueStopped(db: Db, threadId: string, stopped: boolean): void {
  db.updateThreadMeta(threadId, (meta) => {
    if (stopped) meta[QUEUE_STOPPED] = true;
    else delete meta[QUEUE_STOPPED];
  });
}

/** Whether a message, released after the session moved for it, waits with the rest of a queue the user stopped. What a
 * release brings with it, such as the word to go on in a new worktree, was never in the queue. */
export function isParked(db: Db, threadId: string, message: QueuedMessage): boolean {
  return queueStopped(db, threadId) && db.queuedState(message.id) === "queued";
}

export function rememberOpening(db: Db, threadId: string, from: number, messages: readonly string[]): void {
  db.updateThreadMeta(threadId, (meta) => {
    meta[OPENING] = { at: from, messages };
  });
}

export function forgetOpening(db: Db, threadId: string): void {
  db.updateThreadMeta(threadId, (meta) => {
    delete meta[OPENING];
  });
}

/**
 * Puts back what a host that stopped while it opened a turn had taken from the queue: the agent never read it. The
 * conversation goes back to where the turn began, so the message is not shown twice once it is sent. Runs before the
 * runs that host left open are closed: one that began at the same place says the turn was on record after all.
 */
export function requeueUnsent(db: Db, threadId: string): void {
  const opening = db.threadMeta(threadId)[OPENING];
  const from = count(at(opening, "at"));
  if (from === null) return;
  const last = db.turnSpans(threadId).at(-1);
  const recorded = last !== undefined && last.endedAt === null && last.entryIndex === from;
  if (!recorded) {
    if (db.entries(threadId).length > from) db.saveEntries(threadId, [], from);
    const checkpoint = db.checkpoints(threadId).find((made) => made.entryIndex >= from);
    if (checkpoint !== undefined) db.dropCheckpointsAfter(threadId, Math.max(checkpoint.ordinal - 1, 0));
    for (const message of list(at(opening, "messages"))) {
      const id = text(message);
      if (id !== null) db.setQueued(id, "queued", null);
    }
  }
  forgetOpening(db, threadId);
}
