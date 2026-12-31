/** The entries of each conversation. */
import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";

import { type Base, number, numberOrNull, text } from "./connection.ts";
import { attempt, parseJson } from "./decode.ts";
import { snippet } from "./search.ts";
import { nowMs } from "./store.ts";
import { entry, entryOrigin } from "./wire.ts";

const nullableText = (at: string): string => `COALESCE(json_type(item, '${at}'), 'null') IN ('null', 'text')`;
const nullableInt = (at: string, min: number, max: number): string =>
  `(json_type(item, '${at}') IS NULL OR json_type(item, '${at}') = 'null' OR (json_type(item, '${at}') = 'integer' AND json_extract(item, '${at}') BETWEEN ${min} AND ${max}))`;
const optionalBool = (at: string): string => `(json_type(item, '${at}') IS NULL OR json_type(item, '${at}') IN ('true', 'false'))`;

/** SQL check that an item has a shape the entry decoder accepts, used to prove a prefix clean without parsing it in
 * JS. It may reject a readable item (the caller then parses for real), never accept an unreadable one. */
const READABLE_ITEM = `CASE WHEN json_valid(item) THEN CASE
  WHEN json_type(item) <> 'object' OR (SELECT COUNT(*) FROM json_each(item)) <> 1 THEN 0
  WHEN json_type(item, '$.User') = 'text' OR json_type(item, '$.Agent') = 'text'
    OR json_type(item, '$.Thought') = 'text' OR json_type(item, '$.WorkspaceBoundary') = 'text' THEN 1
  WHEN json_type(item, '$.Notice') = 'object'
    AND json_type(item, '$.Notice.text') = 'text'
    AND json_type(item, '$.Notice.error') IN ('true', 'false')
    AND ${nullableText("$.Notice.threadId")}
    AND (json_type(item, '$.Notice.event') IS NULL OR json_type(item, '$.Notice.event') = 'null' OR (
      json_type(item, '$.Notice.event') = 'object'
      AND json_type(item, '$.Notice.event.kind') = 'text'
      AND (json_extract(item, '$.Notice.event.kind') = 'Review'
        OR (json_extract(item, '$.Notice.event.kind') IN ('Compaction', 'Handoff')
          AND json_type(item, '$.Notice.event.active') IN ('true', 'false')))
    )) THEN 1
  WHEN json_type(item, '$.Tool') = 'object'
    AND json_type(item, '$.Tool.id') = 'text'
    AND json_type(item, '$.Tool.title') = 'text'
    AND json_type(item, '$.Tool.kind') = 'text'
    AND json_extract(item, '$.Tool.status') IN ('Pending', 'Running', 'Done', 'Failed', 'Ended')
    AND json_type(item, '$.Tool.content') = 'array'
    AND json_type(item, '$.Tool.locations') = 'array'
    AND ${nullableText("$.Tool.subagent")}
    AND ${nullableText("$.Tool.child_thread_id")}
    AND ${optionalBool("$.Tool.background")}
    AND (json_type(item, '$.Tool.details') IS NULL OR (
      json_type(item, '$.Tool.details') = 'object'
      AND ${nullableText("$.Tool.details.command")}
      AND ${nullableText("$.Tool.details.stdout")}
      AND ${nullableText("$.Tool.details.stderr")}
      AND ${nullableText("$.Tool.details.output")}
      AND ${nullableText("$.Tool.details.server")}
      AND ${nullableText("$.Tool.details.request")}
      AND ${nullableText("$.Tool.details.response")}
      AND ${nullableInt("$.Tool.details.elapsed_ms", 0, 9007199254740991)}
      AND ${nullableInt("$.Tool.details.exit_code", -9007199254740991, 9007199254740991)}
      AND ${nullableInt("$.Tool.details.end_line", 0, 4294967295)}
      AND ${optionalBool("$.Tool.details.terminal_running")}
    ))
    AND NOT EXISTS (
      SELECT 1 FROM json_each(item, '$.Tool.content') AS c
      WHERE (CASE WHEN c.type = 'object' THEN
        (SELECT COUNT(*) FROM json_each(c.value)) = 1 AND (
          json_type(c.value, '$.Text') = 'text'
          OR (json_type(c.value, '$.Image') = 'object'
            AND json_type(c.value, '$.Image.mime') = 'text'
            AND json_type(c.value, '$.Image.data') = 'text')
          OR (json_type(c.value, '$.Diff') = 'object'
            AND json_type(c.value, '$.Diff.path') = 'text'
            AND json_type(c.value, '$.Diff.new') = 'text'
            AND COALESCE(json_type(c.value, '$.Diff.old'), 'null') IN ('null', 'text'))
        )
      ELSE 0 END) IS NOT TRUE
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_each(item, '$.Tool.locations') AS l
      WHERE (CASE WHEN l.type = 'array' THEN
        json_array_length(l.value) = 2
        AND json_type(l.value, '$[0]') = 'text'
        AND (json_type(l.value, '$[1]') = 'null'
          OR (json_type(l.value, '$[1]') = 'integer'
            AND json_extract(l.value, '$[1]') BETWEEN 0 AND 4294967295))
      ELSE 0 END) IS NOT TRUE
    ) THEN 1
  ELSE 0
END ELSE 0 END`;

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

    /** Readable rows before `position`, and how many rows were there in all, using the SQL shape check. */
    #readablePrefix(threadId: string, position: number): { total: number; readable: number } {
      const row = this.row(
        `SELECT COUNT(*) AS total, COALESCE(SUM(${READABLE_ITEM}), 0) AS readable
         FROM thread_items WHERE thread_id = ?1 AND position < ?2`,
        threadId,
        position,
      );
      return {
        total: row === null ? -1 : number(row["total"]),
        readable: row === null ? 0 : number(row["readable"]),
      };
    }

    /** Entries from logical index `fromIndex` on, without reading the history before them when its rows are all valid. */
    entriesFrom(threadId: string, fromIndex: number): Entry[] {
      const entries: Entry[] = [];
      // When every row before `fromIndex` is readable, positions are the array indices and the tail can be read alone.
      const prefix = fromIndex <= 0 ? { total: 0, readable: 0 } : this.#readablePrefix(threadId, fromIndex);
      if (fromIndex <= 0 || (prefix.total === fromIndex && prefix.readable === fromIndex)) {
        for (const row of this.prepare("SELECT item FROM thread_items WHERE thread_id = ?1 AND position >= ?2 ORDER BY position").iterate(threadId, Math.max(0, fromIndex))) {
          const read = attempt(entry, parseJson(row["item"]));
          if (read !== null) entries.push(read);
        }
        return entries;
      }
      let seen = 0;
      for (const row of this.prepare("SELECT item FROM thread_items WHERE thread_id = ?1 ORDER BY position").iterate(threadId)) {
        const read = attempt(entry, parseJson(row["item"]));
        if (read === null) continue;
        if (seen++ < fromIndex) continue;
        entries.push(read);
      }
      return entries;
    }

    /** The logical index of the last user entry, or -1 when there is none, found scanning back from the tail. */
    lastUserIndex(threadId: string): number {
      let position: number | null = null;
      for (const row of this.prepare("SELECT position, item FROM thread_items WHERE thread_id = ?1 ORDER BY position DESC").iterate(threadId)) {
        const read = attempt(entry, parseJson(row["item"]));
        if (read === null || !("User" in read)) continue;
        position = number(row["position"]);
        break;
      }
      if (position === null) return -1;
      const prefix = this.#readablePrefix(threadId, position);
      if (prefix.total === prefix.readable) return prefix.readable;
      let index = -1;
      let seen = 0;
      for (const row of this.prepare("SELECT item FROM thread_items WHERE thread_id = ?1 ORDER BY position").iterate(threadId)) {
        const read = attempt(entry, parseJson(row["item"]));
        if (read === null) continue;
        if ("User" in read) index = seen;
        seen++;
      }
      return index;
    }

    /**
     * The last thing said in the latest turn (after the last user entry), trimmed, scanning back from the tail and
     * stopping at the first blank-free agent entry or at that user entry: a glance costs a parse or two, not the
     * whole history.
     */
    lastSaid(threadId: string): string | null {
      for (const row of this.prepare("SELECT item FROM thread_items WHERE thread_id = ?1 ORDER BY position DESC").iterate(threadId)) {
        const read = attempt(entry, parseJson(row["item"]));
        if (read === null) continue;
        if ("User" in read) return null;
        if ("Agent" in read && read.Agent.trim() !== "") return read.Agent.trim();
      }
      return null;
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
