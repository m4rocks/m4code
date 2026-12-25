/** Sessions linked to each other, kept once per pair. */
import { type Base, text } from "./connection.ts";
import { nowMs } from "./store.ts";

/** The pair in the order it is stored, or `null` when the two cannot be linked. */
function linkPair(a: string, b: string): [string, string] | null {
  if (a === "" || b === "" || a === b) return null;
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) < 0 ? [a, b] : [b, a];
}

export const withLinks = <T extends Base>(Parent: T) =>
  class extends Parent {
    /** Other sessions linked to `threadId`, oldest link first. */
    linkedSessions(threadId: string): string[] {
      return this.rows(
        `SELECT CASE WHEN thread_a = ?1 THEN thread_b ELSE thread_a END AS other
         FROM thread_links
         WHERE thread_a = ?1 OR thread_b = ?1
         ORDER BY created_at ASC`,
        threadId,
      ).map((row) => text(row["other"]));
    }

    /** Links two sessions both ways. True when a new link was made. */
    linkSessions(a: string, b: string): boolean {
      const pair = linkPair(a, b);
      if (pair === null) return false;
      return this.write("INSERT OR IGNORE INTO thread_links (thread_a, thread_b, created_at) VALUES (?1, ?2, ?3)", ...pair, nowMs()) > 0;
    }

    /** Removes the link between two sessions. True if there was one. */
    unlinkSessions(a: string, b: string): boolean {
      const pair = linkPair(a, b);
      return pair !== null && this.write("DELETE FROM thread_links WHERE thread_a = ?1 AND thread_b = ?2", ...pair) > 0;
    }
  };
