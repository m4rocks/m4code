import { Effect } from "effect";

import type { Entry } from "@/protocol/Entry";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { type Failure, refuse, type RpcError } from "../base/errors.ts";
import { newThread } from "../core/sessions.ts";
import { canonical } from "../files/access.ts";
import { capture, restore } from "../git/snapshot.ts";
import { refusal } from "../harness/capabilities.ts";
import { withoutImages } from "../harness/thread/entry.ts";
import type { Host } from "../host.ts";
import { pathKey } from "../platform/paths.ts";
import { notFound } from "../rpc/params.ts";
import { queueStopped } from "../session/queue-state.ts";
import { stopTurn } from "./end.ts";

/** Reading a session's conversation, cutting it back, and forking it. */

export const threadOf = (host: Host, id: string): Effect.Effect<ThreadSummary, RpcError> =>
  Effect.suspend(() => {
    const thread = host.db.thread(id);
    return thread === null ? notFound("thread") : Effect.succeed(thread);
  });

/** A conversation as it stands: a running session's own copy, which it saves a moment after it shows it, else the store's. */
export const entriesNow = (host: Host, id: string): Effect.Effect<readonly Entry[]> =>
  Effect.gen(function* () {
    const live = yield* host.sessions.running(id)?.snapshot ?? Effect.succeed(null);
    return live?.entries ?? host.db.entries(id);
  });

/** Everything about one session, for a client that opens it. */
export const detailOf = (
  host: Host,
  thread: ThreadSummary,
  lazyImages: boolean,
  ifContent: number | null = null,
): Effect.Effect<ThreadDetail> =>
  Effect.gen(function* () {
    const { db, live, sessions } = host;
    const { id } = thread;
    // A running session saves a quarter second behind what it has published, so it answers for itself.
    const now = yield* sessions.running(id)?.snapshot ?? Effect.succeed(null);
    const version = now === null || now.saved ? db.contentVersion(id) : null;
    if (ifContent !== null && version !== null && version === ifContent) {
      return {
        summary: live.decorate(db.thread(id) ?? thread),
        entries: [],
        state: now?.state ?? live.state(id),
        contentVersion: version,
        unchanged: true,
      };
    }
    if (now === null) {
      const stored = db.threadEntries(id);
      return {
        summary: live.decorate(db.thread(id) ?? thread),
        entries: lazyImages ? stored.entries.map(withoutImages) : stored.entries,
        entryTimestamps: stored.timestamps,
        entryOrigins: stored.origins,
        state: live.state(id),
        ...(version === null ? {} : { contentVersion: version }),
      };
    }
    const times = db.entryTimestamps(id);
    return {
      summary: live.decorate(db.thread(id) ?? thread),
      entries: lazyImages ? now.entries.map(withoutImages) : [...now.entries],
      entryTimestamps: now.entries.map((_, index) => times[index] ?? null),
      entryOrigins: [...now.origins],
      state: now.state,
      ...(version === null ? {} : { contentVersion: version }),
    };
  });

const allowed = (host: Host, thread: ThreadSummary, group: "rewind" | "fork"): Effect.Effect<void, RpcError> => {
  const refused = refusal(host.adapter(thread.harness).capabilities[group]);
  return refused === null ? Effect.void : Effect.fail(refuse("failed", refused));
};

const asRpc = (error: Failure): RpcError => refuse("failed", error.message);

export const samePlace = (a: string, b: string): boolean => pathKey(canonical(a) ?? a) === pathKey(canonical(b) ?? b);

/** Cut a conversation back to a checkpoint, and with `files` put the folder's files back as they were then. */
export const rewind = (host: Host, id: string, ordinal: number, files: boolean): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const { db, events, holds, sessions } = host;
    const thread = yield* threadOf(host, id);
    yield* allowed(host, thread, "rewind");
    const checkpoint = db.checkpoints(id).find((made) => made.ordinal === ordinal);
    if (checkpoint === undefined) return yield* notFound("checkpoint");
    // From here until the cut, no queued message may start a turn that writes over what is put back.
    let holding = files;
    if (files) holds.hold(id);
    const cut = Effect.gen(function* () {
      if (files) {
        yield* stopTurn(host, id);
        // A checkpoint's snapshot is of the checkout it was taken in. Restoring it into another one, after the session
        // switched worktrees, would overwrite and delete that checkout's own work.
        const taken = db.checkpointRepo(id, ordinal);
        if (taken !== null && !samePlace(taken, thread.cwd)) {
          return yield* refuse(
            "failed",
            `This checkpoint was made in ${taken}, and the session now works in ${thread.cwd}. Switch back to restore its files, or rewind the conversation only.`,
          );
        }
        const patch = yield* Effect.mapError(capture(thread.cwd, checkpoint.gitRef), asRpc);
        yield* Effect.mapError(restore(thread.cwd, checkpoint.gitRef, patch), asRpc);
      }
      db.dropCheckpointsAfter(id, Math.max(ordinal - 1, 0));
      const length = checkpoint.entryIndex;
      const session = sessions.running(id);
      if (session?.send({ type: "truncate", length }) === true) {
        // What was sent meanwhile goes out after the cut, unless the user stopped the queue. The session lifts the hold.
        if (holding && !queueStopped(db, id) && session.send({ type: "release", message: null })) holding = false;
        return;
      }
      db.saveEntries(id, [], Math.min(length, db.entryCount(id)));
      db.updateThreadMeta(id, (meta) => {
        meta["seedHistory"] = length > 0;
        // A brief written before the cut still says what was cut.
        delete meta["handoffBrief"];
      });
      db.setSessionId(id, null);
      events.publishThread({ type: "truncate", threadId: id, len: length }, id);
    });
    yield* Effect.ensuring(
      cut,
      Effect.sync(() => {
        if (holding) holds.release(id);
      }),
    );
  });

/** A new session that knows what this one knew up to an entry. */
export const fork = (host: Host, id: string, entryIndex: number): Effect.Effect<ThreadSummary, RpcError> =>
  Effect.gen(function* () {
    const { db } = host;
    const source = yield* threadOf(host, id);
    yield* allowed(host, source, "fork");
    // Forked while it writes, a session has said more than it has saved. A client may name an entry past the end.
    const kept = (yield* entriesNow(host, id)).slice(0, entryIndex + 1);
    const { model, effort, permission, worktree } = source;
    const thread: ThreadSummary = { ...newThread(source.cwd, source.projectId, source.harness), title: `${source.title} (fork)`, model, effort, permission, worktree, ...(source.projectOnly === true ? { projectOnly: true } : {}) };
    db.insertThread(thread);
    db.saveEntries(thread.id, kept.map((entry, index) => [index, entry] as const), kept.length);
    db.copyEntryAttachments(id, thread.id, kept.length);
    db.setThreadMeta(thread.id, { seedHistory: true });
    host.live.publishNew(thread);
    return thread;
  });

/** Refuse what the session's agent cannot be forked for. */
export const mayFork = (host: Host, thread: ThreadSummary): Effect.Effect<void, RpcError> => allowed(host, thread, "fork");
