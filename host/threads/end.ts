import { statSync } from "node:fs";

import { Effect } from "effect";

import { messageOf, refuse, type RpcError } from "../base/errors.ts";
import { isBusy } from "../core/sessions.ts";
import { forget } from "../git/snapshot.ts";
import type { Host } from "../host.ts";
import * as logging from "../logging.ts";
import { removeConfig } from "../mcp/config.ts";
import { notFound } from "../rpc/params.ts";
import { queueStopped, setQueueStopped } from "../session/queue-state.ts";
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

/** Delete a session, every session under it, and their rows. The running ones go first: a session's final save would
 * otherwise put back a row that was just deleted. */
export const deleteThread = (host: Host, id: string): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const { db, events, live, sessions } = host;
    if (db.thread(id) === null) return yield* notFound("thread");
    let tree = treeOf(db.threads(), id);
    for (let round = 0; round < ROUNDS; round++) {
      host.subagents.silence(tree);
      if (!(yield* sessions.stop(tree, 5_000))) {
        return yield* refuse("conflict", "That thread's session is still stopping. Try again in a moment.");
      }
      const known = tree.length;
      tree = treeOf(db.threads(), id);
      if (tree.length === known && !tree.some((thread) => sessions.running(thread) !== null)) break;
    }
    const linked = new Set(tree.flatMap((thread) => db.linkedSessions(thread)).filter((other) => !tree.includes(other)));
    // Deepest first, so a client never sees a child outlive the session it hangs from.
    for (const thread of tree.toReversed()) {
      const row = db.thread(thread);
      sessions.forget(thread);
      host.holds.clear(thread);
      host.places.forget(thread);
      if (row !== null) {
        // Its checkpoints' refs are in the project's repository, which its worktree may no longer be there to name.
        const project = db.projects().find((known) => known.id === row.projectId)?.path ?? null;
        const folder = isFolder(row.cwd) ? row.cwd : project;
        // A session that moved to another project left checkpoints in the repository it came from.
        const repos = db.checkpoints(thread).flatMap(({ ordinal }) => db.checkpointRepo(thread, ordinal) ?? []);
        for (const repo of new Set([...(folder === null ? [] : [folder]), ...repos.filter(isFolder)])) yield* forget(repo, thread);
      }
      db.deleteThread(thread);
      if (row !== null) dropChatFolder(host, row.cwd);
      forgetConfig(host, thread);
      events.publish({ type: "threadRemoved", seq: events.nextSeq(), id: thread });
    }
    for (const other of linked) live.publishState(other);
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
