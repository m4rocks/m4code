import { statSync } from "node:fs";

import { Effect } from "effect";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { messageOf, refuse, type RpcError } from "../base/errors.ts";
import { isBusy } from "../core/sessions.ts";
import { forget } from "../git/snapshot.ts";
import type { Host } from "../host.ts";
import * as logging from "../logging.ts";
import { removeConfig } from "../mcp/config.ts";
import { notFound } from "../rpc/params.ts";
import { queueStopped, setQueueStopped } from "../session/queue-state.ts";
import { THREAD_COLUMNS, threadRow } from "../store/threads.ts";
import { dropChatFolder } from "./chats.ts";
import { treeOf } from "./tree.ts";

/** Stopping, closing and deleting sessions. */

/** Whether `done` came true within `patienceMs`, looking every `everyMs`. */
export const waitUntil = (done: () => boolean, patienceMs: number, everyMs: number): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    for (let waited = 0; ; waited += everyMs) {
      if (done()) return true;
      if (waited >= patienceMs) return false;
      yield* Effect.sleep(everyMs);
    }
  });

/** Whether the session stopped answering in time. One that is gone counts as finished. */
export const turnEnds = (host: Host, id: string, patienceMs: number, everyMs: number): Effect.Effect<boolean> =>
  waitUntil(() => !isBusy(host.db.thread(id)?.status ?? "stopped"), patienceMs, everyMs);

/** Longer than a session gives its agent to stop before it ends it, so that one wins. */
const STOP_TURN_MS = 15_000;

/** End the turn a session is running, if any, and wait until it has: an agent still at work would write over files being
 * put back. */
export const stopTurn = (host: Host, id: string): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const running = () => {
      const last = host.db.turnSpans(id).at(-1);
      // Working before its run is on record: it is still taking the checkpoint the turn starts from.
      return (last !== undefined && last.endedAt === null) || host.db.thread(id)?.status === "working";
    };
    if (!running() || !host.sessions.tellRunning(id, { type: "interrupt" })) return;
    if (!(yield* waitUntil(() => !running(), STOP_TURN_MS, 50))) {
      return yield* refuse("conflict", "The agent did not stop, so its files were left alone. Try again in a moment.");
    }
  });

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** How often to look again for a subagent an agent started while it was being stopped. */
const ROUNDS = 3;

/** Forget a session's live MCP config; a stubborn file must not stop the session it belongs to from ending. */
const forgetConfig = (host: Host, thread: string): void => {
  try {
    removeConfig(host.data, thread);
  } catch (error) {
    logging.log("WARN", "removing MCP config failed", { threadId: thread, error: messageOf(error) });
  }
};

const stillWanted = () =>
  refuse("conflict", "That thread changed while its session was stopping, so it was left alone.");

/** Only the rows of the tree under `id`, so guards and stops do not reload every session. */
const treeThreads = (host: Host, id: string): ThreadSummary[] =>
  host.db
    .rows(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM threads WHERE id = ?1
         UNION
         SELECT threads.id FROM threads JOIN tree ON threads.parent_id = tree.id
       )
       SELECT ${THREAD_COLUMNS} FROM threads WHERE id IN (SELECT id FROM tree) ORDER BY last_activity DESC`,
      id,
    )
    .map(threadRow);

const treeIds = (host: Host, id: string): readonly string[] => treeOf(treeThreads(host, id), id);

interface PlannedDeletion {
  readonly thread: string;
  readonly row: ThreadSummary | null;
  readonly repos: readonly string[];
}

/** Delete a session, every session under it, and their rows. The running ones go first: a session's final save would
 * otherwise put back a row that was just deleted. `guard`, when given, must still hold before anything is removed; a
 * guard that stops holding yields a conflict instead of deleting what changed while waiting. */
export const deleteThread = (host: Host, id: string, guard?: () => boolean): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const { db, events, live, sessions } = host;
    if (guard !== undefined && !guard()) return yield* stillWanted();
    if (db.thread(id) === null) return yield* notFound("thread");
    let tree = treeIds(host, id);
    for (let round = 0; round < ROUNDS; round++) {
      host.subagents.silence(tree);
      if (!(yield* sessions.stop(tree, 5_000))) {
        return yield* refuse("conflict", "That thread's session is still stopping. Try again in a moment.");
      }
      const known = tree.length;
      tree = treeIds(host, id);
      if (tree.length === known && !tree.some((thread) => sessions.running(thread) !== null)) break;
    }
    if (guard !== undefined && !guard()) return yield* stillWanted();
    const linked = new Set(tree.flatMap((thread) => db.linkedSessions(thread)).filter((other) => !tree.includes(other)));
    const projects = db.projects();
    // Deepest first, so a client never sees a child outlive the session it hangs from. Collect everything needed for
    // cleanup before the final guard, so no async step sits between that guard and removing the rows.
    const planned = tree.toReversed().map((thread): PlannedDeletion => {
      const row = db.thread(thread);
      if (row === null) return { thread, row, repos: [] };
      // Its checkpoints' refs are in the project's repository, which its worktree may no longer be there to name.
      const project = projects.find((known) => known.id === row.projectId)?.path ?? null;
      const folder = isFolder(row.cwd) ? row.cwd : project;
      // A session that moved to another project left checkpoints in the repository it came from.
      const repos = db.checkpoints(thread).flatMap(({ ordinal }) => db.checkpointRepo(thread, ordinal) ?? []);
      return { thread, row, repos: [...new Set([...(folder === null ? [] : [folder]), ...repos.filter(isFolder)])] };
    });
    if (guard !== undefined && !guard()) return yield* stillWanted();
    db.transaction(() => {
      for (const { thread } of planned) {
        sessions.forget(thread);
        host.holds.clear(thread);
        host.places.forget(thread);
        db.deleteThread(thread);
      }
    });
    for (const { thread, row, repos } of planned) {
      for (const repo of repos) yield* forget(repo, thread);
      if (row !== null) dropChatFolder(host, row.cwd);
      forgetConfig(host, thread);
      events.publish({ type: "threadRemoved", seq: events.nextSeq(), id: thread });
    }
    for (const other of linked) live.publishState(other);
  });

/** One day in milliseconds, for the age a closed session must reach before it may be swept away. */
const DAY_MS = 86_400_000;

/**
 * Delete every root session closed at least `olderThanDays` ago, with everything under it. A pinned or snoozed session
 * is being kept on purpose, and a busy one is still at work, so none of those go. One tree that will not stop is left
 * where it stands rather than holding up the rest. With `dryRun` nothing is deleted and `count` is only how many would go.
 */
export const deleteOldThreads = (
  host: Host,
  olderThanDays = 30,
  dryRun = false,
): Effect.Effect<{ count: number; deleted: string[] }, RpcError> =>
  Effect.gen(function* () {
    if (!Number.isFinite(olderThanDays) || !Number.isInteger(olderThanDays) || olderThanDays < 1) {
      return yield* refuse("bad_request", "`olderThanDays` must be a positive integer.");
    }
    const cutoff = Date.now() - olderThanDays * DAY_MS;
    const kept = (thread: ThreadSummary): boolean =>
      thread.pinnedAt !== null || thread.snoozedUntil !== null || isBusy(thread.status);
    const treeEligibleIn = (
      threads: readonly ThreadSummary[],
      id: string,
      queued: ReadonlySet<string>,
    ): boolean => {
      const byId = new Map(threads.map((thread) => [thread.id, thread]));
      const root = byId.get(id);
      if (root === undefined || root.parentId !== null || root.closedAt === null || root.closedAt > cutoff) return false;
      return treeOf(threads, id).every((member) => {
        const thread = byId.get(member);
        return (
          thread !== undefined &&
          !kept(thread) &&
          thread.lastActivity <= cutoff &&
          !queued.has(thread.id)
        );
      });
    };
    const treeEligible = (id: string): boolean => {
      const rows = treeThreads(host, id);
      const queued = new Set(rows.filter((thread) => host.db.queued(thread.id).length > 0).map((thread) => thread.id));
      return treeEligibleIn(rows, id, queued);
    };
    const all = host.db.threads();
    const queued = new Set(host.db.threadsWithQueuedMessages());
    const roots = all.filter((thread) => treeEligibleIn(all, thread.id, queued));
    if (dryRun) return { count: roots.length, deleted: [] };
    const deleted: string[] = [];
    for (const root of roots) {
      // It may have been reopened, pinned, queued into or set to work again since the list was read.
      const allowed = () => treeEligible(root.id);
      if (!allowed()) continue;
      const outcome = yield* Effect.match(deleteThread(host, root.id, allowed), {
        onFailure: (error) => error,
        onSuccess: () => null,
      });
      if (outcome === null) {
        deleted.push(root.id);
      } else if (outcome.code === "conflict" || outcome.code === "not_found") {
        // A session still stopping refuses with a conflict; leave its tree and carry on with the next one.
        logging.log("WARN", "deleting an old closed session failed", { threadId: root.id, error: messageOf(outcome) });
      } else {
        return yield* outcome;
      }
    }
    return { count: deleted.length, deleted };
  });

/**
 * Deletes the copy of a session that goes on elsewhere, on another device. Answers false, leaving it alone, when it holds
 * something the other one does not: `whole` says whether every entry travelled, and a queue never does.
 */
export const deleteMoved = (host: Host, id: string, whole: () => boolean): Effect.Effect<boolean, RpcError> =>
  Effect.suspend(() => {
    const thread = host.db.thread(id);
    if (thread === null) return Effect.succeed(true);
    if (isBusy(thread.status) || host.db.queued(id).length > 0 || !whole()) return Effect.succeed(false);
    return Effect.as(deleteThread(host, id), true);
  });

/** Close or reopen a session. Closing stops everything in it and cleans up a merged worktree. */
export function setClosed(host: Host, id: string, closed: boolean): RpcError | null {
  if (host.db.thread(id) === null) return notFound("thread");
  host.db.setStamp(id, "closed", closed ? Date.now() : null);
  if (closed) host.db.setStamp(id, "snoozed", null);
  publishClose(host, id, closed);
  return null;
}

export function publishClose(host: Host, id: string, closed: boolean): void {
  host.live.publishRow(id);
  host.peers.schedulePush();
  // Reopening it does not turn Hex back on.
  if (closed && host.settings.current.hex_session === id) host.settings.set([["hex_session", null]], false);
  if (closed)
    host.fork(
      Effect.gen(function* () {
        yield* shutDown(host, id);
        // Not reopened while it was stopping: drop any config a late settings push wrote too.
        if ((host.db.thread(id)?.closedAt ?? null) !== null) {
          for (const thread of treeOf(host.db.threads(), id)) forgetConfig(host, thread);
        }
        yield* host.worktrees.removeIfMerged(id);
      }),
    );
}

/**
 * End what a closed session still has running: its agent and every subagent under it, whose reports would otherwise start
 * it again. What waited in a queue stays there until the user sends something.
 */
const shutDown = (host: Host, id: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { db, sessions } = host;
    const closed = () => (db.thread(id)?.closedAt ?? null) !== null;
    if (!closed()) return;
    // Only what waited before the close: a message sent from here on is the user's word to go on.
    for (const thread of treeOf(db.threads(), id)) if (db.queued(thread).length > 0) setQueueStopped(db, thread, true);
    // An agent can start one more subagent while it is being stopped, so look again until nothing runs.
    for (let round = 0; round < ROUNDS; round++) {
      const tree = treeOf(db.threads(), id);
      if (!closed() || !tree.some((thread) => sessions.running(thread) !== null)) break;
      host.subagents.silence(tree);
      yield* sessions.stop(tree, 10_000);
    }
    // A message the user sent while the agent stopped is in the queue, with nobody left to read it.
    if (sessions.running(id) === null && !queueStopped(db, id) && db.queued(id).length > 0) sessions.start(id);
  });
