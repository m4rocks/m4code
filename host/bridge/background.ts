/**
 * Long tool calls of an agent that cancels one it has waited on too long (`Adapter.toolTimeoutMs`): the cancel would stop
 * the work. A call that outlasts the wait answers with word that it goes on, and its result reaches the session once, as a
 * message. No other agent's calls come here.
 */
import { Deferred, Effect, Exit, Option, Scope } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { APPROVAL_CLOSED, CANCELLED, type Checks } from "../checks/checks.ts";
import type { Host } from "../host.ts";
import { newMessage } from "../threads/create.ts";
import { DISMISSED } from "./consent.ts";
import { SECRET_DECLINED } from "./questions.ts";

/** How much sooner than the agent gives up the call answers. */
const MARGIN_MS = 15_000;
/** How long a call that went on may wait for its approval and then run. */
const LIMIT_MS = 60 * 60_000;
/** How long a finished `callAgain` result waits for the caller's next poll before being forgotten. */
const RETAIN_MS = 60_000;
const DELIVERED =
  "Still running. Its result will arrive as a message: don't poll or call it again; do independent work or end your turn.";

export interface LongCall {
  readonly session: string;
  /** The request's id, under which it can be cancelled. */
  readonly id: string;
  /** A call with the same key is the same work, so it starts nothing. */
  readonly key: unknown;
  /** What the result or the notice names. */
  readonly label: string;
  /** For a caller no message would reach: what it reads instead, and calls again to go on waiting. */
  readonly callAgain?: string;
  /** `stop` is done when the call is cancelled; `deadline` is when the work has to be over, in milliseconds. */
  readonly work: (stop: Deferred.Deferred<void>, deadline: number) => Effect.Effect<string, Failure>;
}

/** Ends `work` as soon as `stop` is done, for work that does not watch it itself. */
export const stoppable = (stop: Deferred.Deferred<void>, work: Effect.Effect<string, Failure>): Effect.Effect<string, Failure> =>
  Effect.raceFirst(work, Effect.andThen(Deferred.await(stop), Effect.fail(failure(CANCELLED))));

interface Job {
  readonly session: string;
  readonly done: Deferred.Deferred<string, Failure>;
  /** The caller was told the result will come as a message. */
  detached: boolean;
  /** The caller polls with `callAgain` instead of receiving a follow-up message. */
  readonly polling: boolean;
}

export function backgroundCalls(host: Host, checks: Checks) {
  const jobs = new Map<string, Job>();
  const scope = Scope.makeUnsafe();

  const deliver = (call: LongCall, stopped: boolean, result: Effect.Effect<string, Failure>) =>
    Effect.match(result, {
      onSuccess: (words) => ({ ok: true, words }),
      onFailure: (error) => ({ ok: false, words: error.message }),
    }).pipe(
      Effect.flatMap(({ ok, words }) =>
        Effect.sync(() => {
          const thread = host.db.thread(call.session);
          if (thread === null || thread.closedAt !== null) return;
          // Stopped, or its question went away: saying so must not start a turn.
          if (stopped || words === APPROVAL_CLOSED || words === DISMISSED || words === SECRET_DECLINED) {
            const left = stopped && call.label === "run_as_admin" ? words.indexOf("It may still be running") : -1;
            const note = left >= 0 ? ` ${words.slice(left)}` : "";
            host.sessions.addNotice(call.session, `The background ${call.label} ${ok ? "finished" : "was cancelled"}.${note}`);
          } else {
            host.sessions.deliver(call.session, newMessage(`Result of ${call.label}:\n${words}`, { origin: { kind: "check" } }), false);
          }
        }),
      ),
    );

  /** Waits for `job` as long as the call may; `otherwise` once it has to answer. */
  const waitFor = (job: Job, windowMs: number, otherwise: () => string) =>
    Deferred.await(job.done).pipe(
      Effect.timeoutOption(windowMs),
      Effect.flatMap(
        Option.match({
          onSome: (words) => Effect.succeed(words),
          // Looked at again with nothing in between, so a result is never both this answer and a message.
          onNone: () => Effect.suspend(() => (Deferred.isDoneUnsafe(job.done) ? Deferred.await(job.done) : Effect.succeed(otherwise()))),
        }),
      ),
    );

  /** How long a call of this session may take to answer, or null when its agent waits for any. */
  const window = (session: string): number | null => {
    const thread = host.db.thread(session);
    const limit = thread === null ? undefined : host.adapter(thread.harness).toolTimeoutMs;
    return limit === undefined ? null : limit - MARGIN_MS;
  };

  const run = (call: LongCall, windowMs: number): Effect.Effect<string, Failure> => {
    const key = JSON.stringify([call.session, call.key]);
    const running = jobs.get(key);
    if (running !== undefined) {
      const { callAgain } = call;
      if (callAgain === undefined) {
        // Not yet promised as a message, so this call can still be the one that hears it.
        if (running.detached) return Effect.succeed(DELIVERED);
        return waitFor(running, windowMs, () => ((running.detached = true), DELIVERED));
      }
      return waitFor(running, windowMs, () => callAgain).pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            if (Deferred.isDoneUnsafe(running.done) && jobs.get(key) === running) jobs.delete(key);
          }),
        ),
      );
    }
    const job: Job = { session: call.session, done: Deferred.makeUnsafe(), detached: false, polling: call.callAgain !== undefined };
    jobs.set(key, job);
    // On record now, so that nothing that stops it can come before there is something to stop.
    const stop = checks.begin(call.session, call.id);
    const work = Effect.suspend(() => call.work(stop, Date.now() + LIMIT_MS)).pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          checks.end(call.id);
          Deferred.doneUnsafe(job.done, exit);
          if (job.polling) {
            return Effect.forkIn(
              Effect.sleep(RETAIN_MS).pipe(
                Effect.andThen(Effect.sync(() => { if (jobs.get(key) === job) jobs.delete(key); })),
              ),
              scope,
            ).pipe(Effect.asVoid);
          }
          jobs.delete(key);
          // Interrupted only when the host quits, which keeps nothing to deliver to.
          return job.detached ? deliver(call, Deferred.isDoneUnsafe(stop), Deferred.await(job.done)) : Effect.void;
        }),
      ),
      Effect.ignore,
    );
    return Effect.forkIn(work, scope, { startImmediately: true }).pipe(
      Effect.andThen(
        waitFor(job, windowMs, () => {
          job.detached = call.callAgain === undefined;
          return call.callAgain ?? DELIVERED;
        }),
      ),
      Effect.onExit(() =>
        Effect.sync(() => {
          if (job.polling && Deferred.isDoneUnsafe(job.done) && jobs.get(key) === job) jobs.delete(key);
        }),
      ),
    );
  };

  const close = Effect.suspend(() => {
    for (const job of jobs.values()) job.detached = false;
    return Scope.close(scope, Exit.void);
  });

  return { window, run, close };
}
