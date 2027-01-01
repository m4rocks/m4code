/** The thread rows. Writes are targeted: two of them on one row never undo what the other changed. */
import type { ContextUse } from "@/protocol/ContextUse";
import type { Harness } from "@/protocol/Harness";
import type { Permission } from "@/protocol/Permission";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { isDeepStrictEqual } from "node:util";

import { failure, messageOf } from "../base/errors.ts";
import { type Base, number, numberOrNull, type Row, text, textOrNull } from "./connection.ts";
import { attempt, isObject, parseJson } from "./decode.ts";
import { nowMs } from "./store.ts";
import { harness, permission, threadStatus } from "./wire.ts";

export const THREAD_COLUMNS =
  "id, project_id, cwd, title, harness, model, effort, permission, status, status_reason, created_at, " +
  "last_activity, last_visited_at, snoozed_until, pinned_at, closed_at, parent_id, side, worktree, tokens, cost_usd, " +
  "context_used, context_size, position, native, project_only";

/** A row holding `THREAD_COLUMNS`. */
export function threadRow(row: Row): ThreadSummary {
  const used = numberOrNull(row["context_used"]);
  const size = numberOrNull(row["context_size"]);
  return {
    id: text(row["id"]),
    projectId: textOrNull(row["project_id"]),
    cwd: text(row["cwd"]),
    title: text(row["title"]),
    harness: attempt(harness, row["harness"]) ?? "claude",
    model: textOrNull(row["model"]),
    effort: textOrNull(row["effort"]),
    permission: attempt(permission, row["permission"]),
    status: attempt(threadStatus, row["status"]) ?? "stopped",
    statusReason: textOrNull(row["status_reason"]),
    createdAt: number(row["created_at"]),
    lastActivity: number(row["last_activity"]),
    lastVisitedAt: numberOrNull(row["last_visited_at"]),
    snoozedUntil: numberOrNull(row["snoozed_until"]),
    pinnedAt: numberOrNull(row["pinned_at"]),
    closedAt: numberOrNull(row["closed_at"]),
    parentId: textOrNull(row["parent_id"]),
    side: number(row["side"]) !== 0,
    worktree: textOrNull(row["worktree"]),
    tokens: number(row["tokens"]),
    costUsd: numberOrNull(row["cost_usd"]),
    context: used === null || size === null ? null : { used, size },
    position: numberOrNull(row["position"]),
    native: number(row["native"]) !== 0,
    ...(number(row["project_only"]) === 0 ? {} : { projectOnly: true }),
  };
}

const STAMPS = {
  pinned: "pinned_at",
  closed: "closed_at",
  snoozed: "snoozed_until",
  visited: "last_visited_at",
  /** Where the user dragged a session in the list (`ThreadSummary.position`). */
  position: "position",
} as const;

/** A triage stamp, each its own column so two of them never fight over one row. */
export type Stamp = keyof typeof STAMPS;

export type ThreadMeta = Record<string, unknown>;

export const withThreads = <T extends Base>(Parent: T) =>
  class extends Parent {
    threads(): ThreadSummary[] {
      return this.rows(`SELECT ${THREAD_COLUMNS} FROM threads ORDER BY last_activity DESC`).map(threadRow);
    }

    /** The most recent top-level sessions (including closed): what a sidebar lists, without the subagents under them. */
    recentThreads(limit: number): ThreadSummary[] {
      return this.rows(
        `SELECT ${THREAD_COLUMNS} FROM threads WHERE parent_id IS NULL ORDER BY last_activity DESC LIMIT ?1`,
        limit,
      ).map(threadRow);
    }

    /** Sessions left running or idle by a previous host, for fast startup recovery. */
    busyOrIdleThreads(): ThreadSummary[] {
      return this.rows(
        `SELECT ${THREAD_COLUMNS} FROM threads WHERE status IN ('working', 'starting', 'needsYou', 'idle')`,
      ).map(threadRow);
    }

    /** Count of open busy sessions for one harness, without hydrating rows. */
    busyThreadCount(harness: Harness): number {
      const row = this.row(
        "SELECT COUNT(*) AS n FROM threads WHERE closed_at IS NULL AND harness = ?1 AND status IN ('working', 'starting', 'needsYou')",
        harness,
      );
      return row === null ? 0 : number(row["n"]);
    }

    /** Threads that recorded an in-progress turn opening before the host stopped. */
    threadsWithOpeningTurn(): string[] {
      return this.rows("SELECT id FROM threads WHERE meta IS NOT NULL AND INSTR(meta, 'openingTurn') > 0").map((row) => text(row["id"]));
    }

    /** Threads that have messages waiting in their queue. */
    threadsWithQueuedMessages(): string[] {
      return this.rows("SELECT DISTINCT thread_id FROM queued_messages WHERE state = 'queued'").map((row) => text(row["thread_id"]));
    }

    /** Top-level sessions currently paused at a usage limit. */
    limitedThreads(): ThreadSummary[] {
      return this.rows(
        `SELECT ${THREAD_COLUMNS} FROM threads WHERE status = 'limited' AND parent_id IS NULL`,
      ).map(threadRow);
    }

    /** Sessions whose snooze deadline has passed. */
    dueSnoozedThreads(now: number): string[] {
      return this.rows("SELECT id FROM threads WHERE snoozed_until IS NOT NULL AND snoozed_until <= ?1", now).map((row) => text(row["id"]));
    }

    thread(id: string): ThreadSummary | null {
      const row = this.row(`SELECT ${THREAD_COLUMNS} FROM threads WHERE id = ?1`, id);
      return row === null ? null : threadRow(row);
    }

    /** Throws a `Failure`. */
    insertThread(thread: ThreadSummary): void {
      try {
        this.prepare(
          `INSERT INTO threads (id, project_id, cwd, title, harness, model, effort, permission, status, created_at, last_activity, parent_id, side, worktree, native, project_only)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
        ).run(
          thread.id,
          thread.projectId,
          thread.cwd,
          thread.title,
          thread.harness,
          thread.model,
          thread.effort,
          thread.permission,
          thread.status,
          thread.createdAt,
          thread.lastActivity,
          thread.parentId,
          thread.side ? 1 : 0,
          thread.worktree,
          thread.native ? 1 : 0,
          thread.projectOnly === true ? 1 : 0,
        );
      } catch (error) {
        throw failure(messageOf(error), error);
      }
    }

    /**
     * A thread's status and why, the columns a session owns. `wake` drops a snooze and a closed timestamp too, since a
     * turn starting is neither.
     */
    setStatus(id: string, status: ThreadStatus, reason: string | null, wake: boolean): boolean {
      return (
        this.write(
          `UPDATE threads SET status = ?2, status_reason = ?3,
           limit_reset_at = CASE WHEN ?2 = 'limited' THEN limit_reset_at END,
           github_cleanup = CASE WHEN ?4 AND github_cleanup = 'ready' THEN 'done' ELSE github_cleanup END,
           snoozed_until = CASE WHEN ?4 THEN NULL ELSE snoozed_until END,
           closed_at = CASE WHEN ?4 THEN NULL ELSE closed_at END
           WHERE id = ?1`,
          id,
          status,
          reason,
          wake ? 1 : 0,
        ) > 0
      );
    }

    rememberLimitReset(id: string, at: number): void {
      this.write("UPDATE threads SET limit_reset_at = ?2 WHERE id = ?1 AND status = 'limited'", id, at);
    }

    limitReset(id: string): number | null {
      return numberOrNull(this.row("SELECT limit_reset_at FROM threads WHERE id = ?1", id)?.["limit_reset_at"]) ?? null;
    }

    claimLimitResume(id: string): boolean {
      return (
        this.write(
          `UPDATE threads SET status = 'idle', status_reason = NULL, limit_reset_at = NULL
           WHERE id = ?1 AND status = 'limited' AND closed_at IS NULL AND snoozed_until IS NULL`,
          id,
        ) === 1
      );
    }

    /** The thread was touched: bumps the stamp the inbox sorts by. */
    touchActivity(id: string, at: number): void {
      this.write("UPDATE threads SET last_activity = ?2 WHERE id = ?1", id, at);
    }

    /** One triage stamp, and nothing else on the row. */
    setStamp(id: string, stamp: Stamp, at: number | null): boolean {
      return this.write(`UPDATE threads SET ${STAMPS[stamp]} = ?2 WHERE id = ?1`, id, at) > 0;
    }

    setTitle(id: string, title: string): boolean {
      return this.write("UPDATE threads SET title = ?2 WHERE id = ?1", id, title) > 0;
    }

    /**
     * The title, but only while it still reads `expected`: a rename during a turn must not be undone by the name a
     * side job generates afterwards.
     */
    setTitleIf(id: string, expected: string, title: string): boolean {
      return this.write("UPDATE threads SET title = ?3 WHERE id = ?1 AND title = ?2", id, expected, title) > 0;
    }

    /** Adds a turn's tokens and cost to the thread's running totals, without reading them first. */
    addUsage(id: string, tokens: number, costUsd: number | null): void {
      this.write(
        "UPDATE threads SET tokens = tokens + ?2, cost_usd = COALESCE(cost_usd, 0) + COALESCE(?3, 0) WHERE id = ?1",
        id,
        tokens,
        costUsd,
      );
    }

    setContext(id: string, context: ContextUse | null): void {
      this.write(
        "UPDATE threads SET context_used = ?2, context_size = ?3 WHERE id = ?1",
        id,
        context?.used ?? null,
        context?.size ?? null,
      );
    }

    /** The model, effort and permission a session mirrors from the live agent; `null` leaves a column as it is. */
    setOptions(id: string, model: string | null, effort: string | null, mode: Permission | null): void {
      this.write(
        "UPDATE threads SET model = COALESCE(?2, model), effort = COALESCE(?3, effort), permission = COALESCE(?4, permission) WHERE id = ?1",
        id,
        model,
        effort,
        mode,
      );
    }

    setProjectOnly(id: string, on: boolean): void {
      this.write("UPDATE threads SET project_only = ?2 WHERE id = ?1", id, on ? 1 : 0);
    }

    /** Puts the model and effort back as given, clearing either when null; `mode` null leaves permission as it is. */
    setOptionsExact(id: string, model: string | null, effort: string | null, mode: Permission | null): void {
      this.write(
        "UPDATE threads SET model = ?2, effort = ?3, permission = COALESCE(?4, permission) WHERE id = ?1",
        id,
        model,
        effort,
        mode,
      );
    }

    /**
     * The harness a handoff moved the conversation to, with the model and effort for it: clearing them is the point,
     * so both are written as given.
     */
    setHarness(id: string, to: Harness, model: string | null, effort: string | null): void {
      this.write("UPDATE threads SET harness = ?2, model = ?3, effort = ?4 WHERE id = ?1", id, to, model, effort);
    }

    deleteThread(id: string): void {
      this.attemptTransaction(undefined, () => {
        for (const sql of [
          "DELETE FROM thread_items WHERE thread_id = ?1",
          "DELETE FROM command_receipts WHERE thread_id = ?1",
          "DELETE FROM effects WHERE thread_id = ?1",
          "DELETE FROM attachments WHERE thread_id = ?1",
          "DELETE FROM entry_attachments WHERE thread_id = ?1",
          "DELETE FROM queued_messages WHERE thread_id = ?1",
          "DELETE FROM runs WHERE thread_id = ?1",
          "DELETE FROM checkpoints WHERE thread_id = ?1",
          "DELETE FROM thread_github WHERE thread_id = ?1",
          "DELETE FROM thread_links WHERE thread_a = ?1 OR thread_b = ?1",
          "DELETE FROM threads WHERE id = ?1",
        ]) {
          this.write(sql, id);
        }
      });
    }

    /** The harness's own session id, which `session/load` or `session/resume` reopens. */
    sessionId(threadId: string): string | null {
      return textOrNull(this.row("SELECT session_id FROM threads WHERE id = ?1", threadId)?.["session_id"]) ?? null;
    }

    /** The folder a session works in, after it moved to another working tree; `worktree` is null in the main checkout. */
    setFolder(threadId: string, cwd: string, worktree: string | null): boolean {
      return this.write("UPDATE threads SET cwd = ?2, worktree = ?3 WHERE id = ?1", threadId, cwd, worktree) > 0;
    }

    /** Into the project's own folder, out of any worktree. Throws when it could not be written. */
    setThreadProject(threadId: string, projectId: string, cwd: string): void {
      this.prepare("UPDATE threads SET project_id = ?2, cwd = ?3, worktree = NULL WHERE id = ?1").run(threadId, projectId, cwd);
    }

    setSessionId(threadId: string, sessionId: string | null): void {
      this.write("UPDATE threads SET session_id = ?2 WHERE id = ?1", threadId, sessionId);
    }

    threadMeta(threadId: string): ThreadMeta {
      const meta = parseJson(this.row("SELECT meta FROM threads WHERE id = ?1", threadId)?.["meta"]);
      return isObject(meta) ? { ...meta } : {};
    }

    /** Changes a thread's metadata in one go, so two writers that own different keys never undo each other. */
    updateThreadMeta<R>(threadId: string, change: (meta: ThreadMeta) => R): R {
      const stored = this.threadMeta(threadId);
      const meta = structuredClone(stored);
      const result = change(meta);
      if (!isDeepStrictEqual(meta, stored)) this.setThreadMeta(threadId, meta);
      return result;
    }

    /** Replaces a thread's metadata whole. Only for a thread nothing else writes yet; see `updateThreadMeta`. */
    setThreadMeta(threadId: string, meta: ThreadMeta): void {
      this.write("UPDATE threads SET meta = ?2 WHERE id = ?1", threadId, JSON.stringify(meta));
    }

    githubCleanup(id: string): string | null {
      return textOrNull(this.row("SELECT github_cleanup FROM threads WHERE id = ?1", id)?.["github_cleanup"]) ?? null;
    }

    /** Claims one cleanup per closed set, and only advances that same cleanup after its own successful turn. */
    advanceCleanup(id: string, from: string | null, to: string): boolean {
      return (
        this.write(
          `UPDATE threads SET github_cleanup = ?3,
           closed_at = CASE WHEN ?3 = 'done' THEN ?4 ELSE closed_at END
           WHERE id = ?1 AND github_cleanup IS ?2
           AND closed_at IS NULL AND snoozed_until IS NULL AND native = 0 AND (parent_id IS NULL OR side = 1)
           AND status IN ('idle','stopped')
           AND NOT EXISTS (SELECT 1 FROM queued_messages WHERE thread_id = ?1 AND state = 'queued')
           AND EXISTS (SELECT 1 FROM thread_github WHERE thread_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM thread_github WHERE thread_id = ?1 AND seen_open = 0)
           AND NOT EXISTS (SELECT 1 FROM thread_github WHERE thread_id = ?1 AND COALESCE(state, '') NOT IN ('closed','merged'))`,
          id,
          from,
          to,
          nowMs(),
        ) === 1
      );
    }
  };
