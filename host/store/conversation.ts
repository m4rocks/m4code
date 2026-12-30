/** The entries of each conversation. */
import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";

import { type Base, number, numberOrNull, text } from "./connection.ts";
import { attempt, parseJson } from "./decode.ts";
import { snippet } from "./search.ts";
import { nowMs } from "./store.ts";
import { entry, entryOrigin } from "./wire.ts";

export interface ThreadEntries {
  readonly entries: Entry[];
  readonly timestamps: (number | null)[];
  readonly origins: (EntryOrigin | null)[];
}

export const withConversation = <T extends Base>(Parent: T) =>
  class extends Parent {
    entryCount(threadId: string): number {
      const row = this.row("SELECT COUNT(*) AS n FROM thread_items WHERE thread_id = ?1", threadId);
      return row === null ? 0 : number(row["n"]);
    }

    /** Monotonic content revision for top-level sessions (maintained by SQLite triggers on `thread_items`). */
    contentVersion(threadId: string): number | null {
      const row = this.row("SELECT content FROM session_versions WHERE id = ?1 AND deleted = 0", threadId);
      return row === null ? null : numberOrNull(row["content"]);
    }

    /** Entries, timestamps and origins in one table scan instead of three. */
    threadEntries(threadId: string): ThreadEntries {
      const entries: Entry[] = [];
      const timestamps: (number | null)[] = [];
      const origins: (EntryOrigin | null)[] = [];
      for (const row of this.prepare("SELECT item, created_at, origin FROM thread_items WHERE thread_id = ?1 ORDER BY position").iterate(threadId)) {
        const read = attempt(entry, parseJson(row["item"]));
        if (read === null) continue;
        entries.push(read);
        timestamps.push(numberOrNull(row["created_at"]));
        origins.push(attempt(entryOrigin, parseJson(row["origin"])));
      }
      return { entries, timestamps, origins };
    }

    entries(threadId: string): Entry[] {
      const entries: Entry[] = [];
      // Read row by row: a long conversation's text is not held twice.
      for (const row of this.prepare("SELECT item FROM thread_items WHERE thread_id = ?1 ORDER BY position").iterate(threadId)) {
        const read = attempt(entry, parseJson(row["item"]));
        if (read !== null) entries.push(read);
      }
      return entries;
    }

    entryTimestamps(threadId: string): (number | null)[] {
      return this.rows("SELECT created_at FROM thread_items WHERE thread_id = ?1 ORDER BY position", threadId).map((row) =>
        numberOrNull(row["created_at"]),
      );
    }

    /** How each user message arrived, by position, `null` for the usual way and for other entries. */
    entryOrigins(threadId: string): (EntryOrigin | null)[] {
      return this.rows("SELECT origin FROM thread_items WHERE thread_id = ?1 ORDER BY position", threadId).map((row) =>
        attempt(entryOrigin, parseJson(row["origin"])),
      );
    }

    /**
     * Upserts the given positions and cuts anything at or past `length`. `origins` names the positions that arrived
     * some other way than the composer; a position it leaves out keeps the origin it has.
     */
    saveEntries(
      threadId: string,
      changed: ReadonlyArray<readonly [position: number, entry: Entry]>,
      length: number,
      origins: ReadonlyMap<number, EntryOrigin> = new Map(),
    ): void {
      this.attemptTransaction(undefined, () => {
        const stamp = nowMs();
        const upsert = this.prepare(
          `INSERT INTO thread_items (thread_id, position, item, created_at, origin) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(thread_id, position) DO UPDATE SET item = excluded.item, created_at = COALESCE(thread_items.created_at, excluded.created_at),
           origin = COALESCE(excluded.origin, thread_items.origin)`,
        );
        for (const [position, item] of changed) {
          // Rebuilt, so the bytes do not depend on the order the caller set its fields in: a row that reads differently
          // counts as changed content.
          const stored = attempt(entry, item);
          if (stored === null) continue;
          const origin = origins.get(position);
          upsert.run(
            threadId,
            position,
            JSON.stringify(stored),
            stamp,
            origin === undefined ? null : JSON.stringify(entryOrigin(origin)),
          );
        }
        this.prepare("DELETE FROM thread_items WHERE thread_id = ?1 AND position >= ?2").run(threadId, length);
        this.prepare("DELETE FROM entry_attachments WHERE thread_id = ?1 AND position >= ?2").run(threadId, length);
      });
    }

    /**
     * Searches the user and agent messages of top-level sessions for every one of the lower-case `wanted` words, and
     * answers with a snippet for each thread whose conversation has them all.
     */
    searchThreadSnippets(wanted: readonly string[]): Map<string, string> {
      const out = new Map<string, string>();
      if (wanted.length === 0) return out;
      const userOrAgent = `(ti.item LIKE '{"User":%' OR ti.item LIKE '{"Agent":%')`;
      const clauses = wanted.map(
        (_, i) => `EXISTS (SELECT 1 FROM thread_items ti WHERE ti.thread_id = t.id AND ${userOrAgent} AND INSTR(LOWER(ti.item), ?${i + 1}) > 0)`,
      );
      let candidates: string[];
      try {
        candidates = this.connection
          .prepare(`SELECT t.id FROM threads t WHERE t.parent_id IS NULL AND ${clauses.join(" AND ")} ORDER BY t.last_activity DESC LIMIT 100`)
          .all(...wanted)
          .map((row) => text(row["id"]));
      } catch {
        return out;
      }
      const messageRows = this.prepare(
        `SELECT item FROM thread_items WHERE thread_id = ?1 AND (item LIKE '{"User":%' OR item LIKE '{"Agent":%') ORDER BY position`,
      );
      for (const id of candidates) {
        const texts = messageRows.all(id).flatMap((row) => {
          const item = parseJson(text(row["item"]));
          if (item === null || typeof item !== "object") return [];
          const said = "User" in item && typeof item.User === "string"
            ? item.User
            : "Agent" in item && typeof item.Agent === "string"
              ? item.Agent
              : "";
          return /\P{White_Space}/u.test(said) ? [said] : [];
        });
        const found = snippet(texts, wanted);
        if (found !== null) out.set(id, found);
      }
      return out;
    }
  };
