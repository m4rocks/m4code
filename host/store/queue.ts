/** Messages waiting for their turn. */
import type { QueuedMessage } from "@/protocol/QueuedMessage";

import { type Base, number, type Row, text, textOrNull } from "./connection.ts";
import { array, attempt, parseJson, string } from "./decode.ts";
import { entryOrigin, handoffTarget } from "./wire.ts";

function queuedRow(row: Row): QueuedMessage {
  const origin = attempt(entryOrigin, parseJson(row["origin"]));
  const handoff = attempt(handoffTarget, parseJson(row["handoff"]));
  return {
    id: text(row["id"]),
    text: text(row["text"]),
    attachments: attempt(array(string), parseJson(row["attachments"])) ?? [],
    createdAt: number(row["created_at"]),
    ...(origin === null ? {} : { origin }),
    ...(handoff === null ? {} : { handoff }),
  };
}

/** A steer or an answer belongs to the turn that is running, so it goes ahead of what waits for the next one. */
const isFollowUp = (message: QueuedMessage): boolean => message.origin?.kind === "steer" || message.origin?.kind === "answer";

export const withQueue = <T extends Base>(Parent: T) =>
  class extends Parent {
    /** Where a queued message stands: `queued`, `sent` or `cancelled`; `null` for one that was never stored. */
    queuedState(id: string): string | null {
      return textOrNull(this.row("SELECT state FROM queued_messages WHERE id = ?1", id)?.["state"]) ?? null;
    }

    queued(threadId: string): QueuedMessage[] {
      return this.rows(
        "SELECT id, text, attachments, created_at, origin, handoff FROM queued_messages WHERE thread_id = ?1 AND state = 'queued' ORDER BY created_at, rowid",
        threadId,
      )
        .map(queuedRow)
        .sort((a, b) => Number(!isFollowUp(a)) - Number(!isFollowUp(b)));
    }

    enqueue(threadId: string, message: QueuedMessage): boolean {
      return (
        this.write(
          `INSERT INTO queued_messages (id, thread_id, text, attachments, created_at, origin, handoff) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(id) DO UPDATE SET origin = excluded.origin, handoff = excluded.handoff WHERE queued_messages.state = 'queued'`,
          message.id,
          threadId,
          message.text,
          JSON.stringify(message.attachments),
          message.createdAt,
          message.origin === undefined ? null : JSON.stringify(entryOrigin(message.origin)),
          message.handoff === undefined ? null : JSON.stringify(handoffTarget(message.handoff)),
        ) > 0
      );
    }

    /** Moves a waiting message to the front of its thread's queue. */
    promoteQueued(threadId: string, id: string): boolean {
      return (
        this.write(
          `UPDATE queued_messages SET created_at = (SELECT MIN(created_at) - 1 FROM queued_messages WHERE thread_id = ?1 AND state = 'queued')
           WHERE id = ?2 AND thread_id = ?1 AND state = 'queued'`,
          threadId,
          id,
        ) > 0
      );
    }

    setQueued(id: string, state: string, replacement: string | null): void {
      this.write("UPDATE queued_messages SET state = ?2, text = COALESCE(?3, text) WHERE id = ?1", id, state, replacement);
    }
  };
