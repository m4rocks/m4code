import { Effect, Option } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { type Failure, failure } from "../base/errors.ts";
import { v7 } from "../base/uuid.ts";
import { notice } from "../harness/thread/entry.ts";
import type { SessionCommand, SessionHandle } from "../session/handle.ts";
import { queueStopped } from "../session/queue-state.ts";
import type { Db } from "../store/db.ts";
import type { LiveSessions } from "./live.ts";

/** How long an agent started ahead of a message waits for one: long enough to write it, short enough that a box typed in
 * and left does not keep a program running. */
const WARM_FOR = "10 minutes";

export const UPDATE_BUSY = "Finish active sessions, clear queued messages and close terminals before updating.";
export const UPDATE_TERMINALS = "Close open terminals before updating.";

/** Why a session whose turn the host's own end cut off says it stopped. */
export const HOST_STOPPED = "The host stopped during the last turn. Send a message to continue.";

/** A turn is running, waits on the user, or is about to start. */
export const isBusy = (status: ThreadStatus): boolean => status === "working" || status === "starting" || status === "needsYou";

/** Stopped, failed or limited: a session that is not at work and will not resume a turn by itself. */
export const isTerminalStatus = (status: ThreadStatus): boolean => status === "stopped" || status === "failed" || status === "limited";

export interface SessionsNeeds {
  readonly db: Db;
  readonly live: LiveSessions;
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  /** Start a thread's session; `ahead` starts its agent before there is anything to send it. */
  readonly spawn: (threadId: string, ahead: boolean) => SessionHandle;
  readonly terminalsOpen: () => boolean;
  /** Whether a live terminal cannot be respawned at the next start, so an update must still wait for it. */
  readonly unresumableTerminalsOpen: () => boolean;
  /** Whether a restarting host carries interrupted sessions on at its next start. */
  readonly autoResumeOnStartup?: () => boolean;
}

/** The sessions running now, one for each thread at most. */
export class Sessions {
  readonly #needs: SessionsNeeds;
  readonly #running = new Map<string, SessionHandle>();
  #closing = false;
  #updateApproved = false;

  constructor(needs: SessionsNeeds) {
    this.#needs = needs;
  }

  /** Whether an update was approved with auto-resume on: the stop still saves terminals if the setting was since turned off. */
  get updateApproved(): boolean {
    return this.#updateApproved;
  }

  /** The thread's session, started when there is none. */
  start(threadId: string): SessionHandle {
    const running = this.#running.get(threadId);
    if (running !== undefined) return running;
    return this.#spawn(threadId, false);
  }

  #spawn(threadId: string, ahead: boolean): SessionHandle {
    const handle = this.#needs.spawn(threadId, ahead);
    this.#running.set(threadId, handle);
    return handle;
  }

  running(threadId: string): SessionHandle | null {
    return this.#running.get(threadId) ?? null;
  }

  /** Every thread with a session, whether or not it is in a turn. */
  get ids(): readonly string[] {
    return [...this.#running.keys()];
  }

  /**
   * Start a closed session's agent because a message is being written to it, so the message does not wait for the agent to
   * load. One nothing is sent to is stopped again.
   */
  warm(thread: ThreadSummary): void {
    const { db, fork } = this.#needs;
    if (thread.status !== "stopped" || thread.closedAt !== null || thread.native || queueStopped(db, thread.id)) return;
    if (this.#running.has(thread.id)) return;
    const handle = this.#spawn(thread.id, true);
    fork(
      Effect.sleep(WARM_FOR).pipe(
        Effect.andThen(
          Effect.suspend((): Effect.Effect<unknown> => (db.thread(thread.id)?.lastActivity === thread.lastActivity ? handle.stopIfIdle : Effect.void)),
        ),
      ),
    );
  }

  /** Hand `command` to the thread's session, started when there is none. One that lets go of the thread in between
   * refuses it, and the next one takes it. */
  tell(threadId: string, command: SessionCommand): void {
    while (!this.start(threadId).send(command)) {
      if (this.#needs.db.thread(threadId) === null) return;
      // A session lets go of its thread as it closes; one that broke instead may still be here.
      this.#running.delete(threadId);
    }
  }

  /** Hand `command` to the thread's session only if one runs. Whether it took it. */
  tellRunning(threadId: string, command: SessionCommand): boolean {
    return this.#running.get(threadId)?.send(command) ?? false;
  }

  deliver(threadId: string, message: QueuedMessage, steer: boolean, unasked = false): void {
    this.tell(threadId, { type: "send", message, steer, unasked });
  }

  /** A line in the conversation, through the session when one runs so its entries stay in step. */
  addNotice(threadId: string, words: string): void {
    if (this.tellRunning(threadId, { type: "notice", text: words })) return;
    this.#needs.live.appendEntries(threadId, [notice(words, false)]);
  }

  /** Forget a session that is ending. `last` closes its mailbox and keeps what was still in it, before anyone can be
   * handed this session or start the next one. */
  retire<R>(threadId: string, last: () => R): R {
    const result = last();
    this.#running.delete(threadId);
    this.#needs.live.retire(threadId);
    return result;
  }

  /** The thread is gone, and with it whatever was running. */
  forget(threadId: string): void {
    this.#running.delete(threadId);
    this.#needs.live.forget(threadId);
  }

  /** Open busy sessions, counted in the store without hydrating every thread row. */
  get busyCount(): number {
    const row = this.#needs.db
      .prepare("SELECT COUNT(*) AS n FROM threads WHERE closed_at IS NULL AND status IN ('working', 'starting', 'needsYou')")
      .get();
    return row === undefined ? 0 : Number(row["n"]);
  }

  /** End every idle session so the app can be replaced, or say what is in the way. A session is asked too, not only its
   * saved status: a send or an approval can race the click. With auto-resume on, the host stops every session where it
   * stands and the next one carries its turns on, and its terminals are saved for the next start to respawn; only a
   * terminal that cannot be respawned still blocks. */
  readonly prepareUpdate: Effect.Effect<void, Failure> = Effect.suspend(() => {
    if (this.#needs.autoResumeOnStartup?.() === true) {
      if (this.#needs.unresumableTerminalsOpen()) return failure(UPDATE_TERMINALS);
      const reset = Effect.sync(() => {
        this.#closing = false;
      });
      return Effect.flatMap(
        Effect.onError(this.stopAll(5_000), () => reset),
        (stopped): Effect.Effect<void, Failure> => {
          const refused = !stopped || this.#running.size > 0 ? UPDATE_BUSY : this.#needs.unresumableTerminalsOpen() ? UPDATE_TERMINALS : null;
          if (refused === null) {
            this.#updateApproved = true;
            return Effect.void;
          }
          this.#updateApproved = false;
          return Effect.andThen(reset, failure(refused));
        },
      );
    }
    const busy = () => this.busyCount !== 0 || this.#needs.terminalsOpen();
    if (busy()) return failure(UPDATE_BUSY);
    const idle = Effect.forEach([...this.#running.values()], (handle) => handle.stopIfIdle, { concurrency: "unbounded" });
    return Effect.flatMap(Effect.timeoutOption(idle, "5 seconds"), (stopped): Effect.Effect<void, Failure> => {
      if (Option.isNone(stopped) || this.#running.size > 0 || busy()) return failure(UPDATE_BUSY);
      return Effect.void;
    });
  });

  /**
   * Stop these sessions and wait, with one deadline for all, until each has saved its work and let go of its thread.
   * False when one is still writing after `total`, which means whatever deletes or replaces the rows must not go ahead.
   */
  stop(threadIds: readonly string[], total: number): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      const stopping = threadIds.flatMap((id) => this.#running.get(id)?.stop() ?? []);
      return Effect.map(Effect.timeoutOption(Effect.all(stopping, { concurrency: "unbounded" }), total), Option.isSome);
    });
  }

  /** Whether the host is on its way out: what ends from here on is picked up by the next one. */
  get closing(): boolean {
    return this.#closing;
  }

  /** Stop every session, so a host on its way out leaves rows that say what happened. */
  stopAll(total: number): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      this.#closing = true;
      return this.stop(this.ids, total);
    });
  }
}

/** A delegated worker of another session; a side chat has a parent too but is the user's. */
export const isSubagent = (thread: ThreadSummary): boolean => thread.parentId !== null && !thread.side;

/** Whether a thread still has subagents working under it, whose reports would start turns of their own, asked of the
 * store directly instead of hydrating every thread row. */
export const workingChildren = (db: Db, threadId: string): boolean =>
  db
    .prepare(
      "SELECT 1 FROM threads WHERE parent_id = ?1 AND side = 0 AND closed_at IS NULL AND status IN ('working', 'starting', 'needsYou') LIMIT 1",
    )
    .get(threadId) !== undefined;

/** Whether a thread was the user's own work that the host stopped on its way out: open, not a subagent, and not failed
 * or limited. */
export const resumesOnStartup = (thread: ThreadSummary): boolean =>
  thread.closedAt === null && !isSubagent(thread) && thread.status !== "failed" && thread.status !== "limited";

/** Whether `message` is a parent's follow-up to its subagent, which runs even after a turn of the child that failed. */
export const isFromParent = (thread: ThreadSummary, message: QueuedMessage | undefined): boolean =>
  isSubagent(thread) && message?.origin?.kind === "session" && message.origin.id === thread.parentId;

/** A row for a new session. */
export const newThread = (cwd: string, projectId: string | null, harness: Harness, now: number = Date.now()): ThreadSummary => ({
  id: v7(),
  projectId,
  cwd,
  title: "New session",
  harness,
  model: null,
  effort: null,
  permission: null,
  status: "stopped",
  statusReason: null,
  createdAt: now,
  lastActivity: now,
  lastVisitedAt: now,
  snoozedUntil: null,
  pinnedAt: null,
  closedAt: null,
  parentId: null,
  side: false,
  worktree: null,
  tokens: 0,
  costUsd: null,
  context: null,
  position: null,
  native: false,
});
