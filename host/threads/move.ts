import { Effect, Option } from "effect";

import type { HandoffTarget } from "@/protocol/HandoffTarget";
import type { Harness } from "@/protocol/Harness";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { refuse, type RpcError } from "../base/errors.ts";
import { OneShot } from "../base/one-shot.ts";
import { handoffRefusal } from "../harness/capabilities.ts";
import { notice } from "../harness/thread/entry.ts";
import type { Host } from "../host.ts";
import { notFound } from "../rpc/params.ts";
import { queueStopped } from "../session/queue-state.ts";
import { turnEnds } from "./end.ts";

/** Changing what runs a session: its model, its effort, or its whole agent. */

/** Set a session's model, effort or both: on its row, and in its agent when one runs. */
export function setOptions(host: Host, id: string, model: string | null, effort: string | null): void {
  host.db.setOptions(id, model, effort, null);
  host.live.publishRow(id);
  if (model !== null) host.sessions.tellRunning(id, { type: "setOption", category: "model", value: model });
  if (effort !== null) host.sessions.tellRunning(id, { type: "setOption", category: "thought_level", value: effort });
}

/** The same, on the user's word: either makes the next turn read the whole conversation again. */
export function changeOptions(host: Host, id: string, model: string | null, effort: string | null): void {
  if (model === null && effort === null) return;
  host.insight.bust(id, "settings");
  setOptions(host, id, model, effort);
}

/** From here on a cold or unknown cache makes a brief cost more than it saves. */
const COLD_PIVOT_TOKENS = 50_000;

/**
 * A brief the outgoing session writes while its cache is warm, so the next agent starts from the session's own summary.
 * Never starts an agent, and never wakes a session that is cold, busy or large with an unknown cache: those hand over their
 * saved history instead.
 */
export const liveBrief = (host: Host, id: string): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const { db, live, sessions } = host;
    const session = sessions.running(id);
    const thread = db.thread(id);
    if (session === null || thread?.status !== "idle" || !host.insight.suggests()) return null;
    const cold = live.isCacheCold(id, Date.now()) || live.state(id).cacheExpired === true;
    const large = live.cacheDeadline(id) === null && (thread.context?.used ?? 0) >= COLD_PIVOT_TOKENS;
    if ((db.threadMeta(id)["cacheBust"] ?? null) !== null || cold || large) return null;
    const reply = new OneShot<string>();
    if (!session.send({ type: "brief", reply })) return null;
    const brief = yield* Effect.timeoutOption(reply.wait, "45 seconds");
    if (Option.isSome(brief)) return brief.value;
    // A brief that never came back must not keep spending, nor keep the session busy so the move cannot fall back to the
    // saved history: stop it and give it a moment to settle.
    session.send({ type: "stopBrief" });
    yield* turnEnds(host, id, 10_000, 200);
    return null;
  });

/** The session as it stands before a move to `harness`, or null when it already runs there. */
const moveTarget = (host: Host, id: string, harness: Harness): Effect.Effect<ThreadSummary | null, RpcError> =>
  Effect.suspend(() => {
    const thread = host.db.thread(id);
    if (thread === null) return notFound("thread");
    if (thread.harness === harness) return Effect.succeed(null);
    const refused = handoffRefusal(host.adapter(thread.harness), host.adapter(harness));
    return refused === null ? Effect.succeed(thread) : refuse("unsupported", refused);
  });

/** Move a conversation to another agent: the old one ends, and the new one is given what was said. */
export const handoff = (host: Host, id: string, target: HandoffTarget): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const thread = yield* moveTarget(host, id, target.harness);
    if (thread === null) return changeOptions(host, id, target.model, target.effort);
    // With a warm cache, the outgoing agent writes the brief itself. It must then stop before anything queued can start, so
    // the brief still describes where the session is.
    const brief = yield* liveBrief(host, id);
    const session = brief === null ? null : host.sessions.running(id);
    if (session !== null) {
      const idle = yield* Effect.timeoutOption(session.stopIfIdle, "5 seconds");
      if (Option.isNone(idle) || !idle.value) {
        return yield* refuse("conflict", "The session changed during handoff. Finish the current work first.");
      }
    }
    yield* moveOver(host, thread, target, brief);
  });

/** Stop a session's agent and start the target's in its place, with `brief` or else the transcript to go on. */
const moveOver = (host: Host, thread: ThreadSummary, target: HandoffTarget, brief: string | null): Effect.Effect<void, RpcError> =>
  host.places.of(thread.id).withPermit(
    Effect.gen(function* () {
      const { db, live, sessions } = host;
      const { id } = thread;
      // The old session must be gone before the row changes: while it lives it keeps saving its own status and turns, and
      // would be handed out instead of a new one. One that will not stop is an error, not a move that silently did nothing.
      if (!(yield* sessions.stop([id], 5_000))) return yield* refuse("conflict", "The running session did not stop. Try again in a moment.");
      const [from, to] = [host.adapter(thread.harness).name, host.adapter(target.harness).name];
      db.setHarness(id, target.harness, target.model, target.effort);
      // One a message started in between still runs the old agent.
      if (sessions.running(id) !== null) yield* sessions.stop([id], 5_000);
      db.setSessionId(id, null);
      const seeds = db.entries(id).length > 0;
      db.updateThreadMeta(id, (meta) => Object.assign(meta, { seedHistory: seeds, seedFrom: from, handoffBrief: brief, cacheBust: "handoff" }));
      live.appendEntries(id, [notice(`Handed off from ${from} to ${to}.`, false)]);
      live.publishRow(id);
      sessions.start(id);
    }),
  );

/**
 * Move a session to the agent `message`, first in its queue, was written for, and then send it. The queue is held until the
 * session takes the message. If the move fails, the message still goes, to the agent the session has, rather than being
 * lost.
 */
export function startQueuedHandoff(host: Host, id: string, queued: QueuedMessage): void {
  const { handoff: target, ...message } = queued;
  if (target === undefined) return;
  const { db, holds, sessions } = host;
  holds.hold(id);
  const release = (next: QueuedMessage | null) => {
    sessions.tell(id, { type: "release", message: next });
    if (db.thread(id) === null) holds.release(id);
  };
  const moved: Effect.Effect<boolean, RpcError> = Effect.gen(function* () {
    // The turn before it may still be putting itself away.
    yield* turnEnds(host, id, 10_000, 50);
    const thread = yield* moveTarget(host, id, target.harness);
    if (thread === null) {
      changeOptions(host, id, target.model, target.effort);
      return true;
    }
    const brief = yield* liveBrief(host, id);
    if (queueStopped(db, id)) {
      holds.release(id);
      return false;
    }
    // Taken back meanwhile: the session stays, and what is next in the queue goes.
    if (db.queuedState(message.id) !== "queued") {
      release(null);
      return false;
    }
    yield* moveOver(host, thread, target, brief);
    return true;
  });
  host.fork(
    moved.pipe(
      Effect.catch((error) => Effect.as(Effect.logWarning("queued handoff failed, sending on the current harness", { thread: id, why: error.message }), true)),
      // The session lifts the hold and sends the message as it takes this.
      Effect.map((sends) => {
        if (sends) release(message);
      }),
    ),
  );
}
