/**
 * `run_check` for an agent that cancels a tool call it has waited on too long (`Adapter.toolTimeoutMs`): the cancel would
 * stop the command. A check that outlasts the wait answers with word that it goes on, and its result reaches the session
 * once, as a message. Every other agent waits for the answer as before.
 */
import { Clock, Deferred, Effect, Exit, Option, Scope } from "effect";

import type { Failure } from "../base/errors.ts";
import { at } from "../base/json.ts";
import { firstChars } from "../base/text.ts";
import type { Host } from "../host.ts";
import type { BridgeRequest } from "../mcp/files.ts";
import { parseProfile } from "../session/ports.ts";
import { newMessage } from "../threads/create.ts";
import type { Approvals } from "./approval.ts";
import { APPROVAL_CLOSED, CANCELLED, type CheckNeeds, type Checks, runCheck } from "./checks.ts";

/** How much sooner than the agent gives up the call answers. */
const MARGIN_MS = 15_000;
/** How long a check that went on may wait for its approval and then run. */
const LIMIT_MS = 60 * 60_000;
const DELIVERED =
  "Still running. Its result will arrive as a message: don't poll or run it again; do independent work or end your turn.";
const CALL_AGAIN = "Still running. Call run_check again with the same arguments to wait for it.";

interface Job {
  readonly done: Deferred.Deferred<string, Failure>;
  /** The caller was told the result will come as a message. */
  detached: boolean;
}

export function backgroundChecks(host: Host, needs: CheckNeeds & { readonly lasting: Approvals }, checks: Checks) {
  const jobs = new Map<string, Job>();
  const scope = Scope.makeUnsafe();

  const deliver = (session: string, command: string, result: Effect.Effect<string, Failure>) =>
    Effect.match(result, { onSuccess: (words) => words, onFailure: (error) => error.message }).pipe(
      Effect.flatMap((words) =>
        Effect.sync(() => {
          const thread = host.db.thread(session);
          if (thread === null || thread.closedAt !== null) return;
          const named = `\`${firstChars(command, 240)}\``;
          // Stopped, or its question went away with the agent: saying so must not start a turn.
          if (words === CANCELLED || words === APPROVAL_CLOSED) host.sessions.addNotice(session, `The background check ${named} was cancelled.`);
          else host.sessions.deliver(session, newMessage(`Result of run_check ${named}:\n${words}`, { origin: { kind: "check" } }), false);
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

  const run = (session: string, request: BridgeRequest): Effect.Effect<string, Failure> => {
    const thread = host.db.thread(session);
    const limit = thread === null ? undefined : host.adapter(thread.harness).toolTimeoutMs;
    if (limit === undefined) {
      const stop = checks.begin(session, request.id);
      // The check answers a little before its deadline, as every tool does.
      return runCheck(host, needs, session, request.args, request.deadline * 1000 - 2_000, stop).pipe(
        Effect.ensuring(Effect.sync(() => checks.end(request.id))),
      );
    }
    // A worker's parent hears from it when its turn ends, so a later message would be lost: it waits by calling again.
    const worker = parseProfile(host.db.threadMeta(session)["mcpProfile"]) !== "main";
    const windowMs = limit - MARGIN_MS;
    const key = JSON.stringify([session, ...["command", "cwd", "runner", "timeout_seconds"].map((name) => at(request.args, name))]);
    const running = jobs.get(key);
    if (running !== undefined) {
      if (!worker) return Effect.succeed(DELIVERED);
      return waitFor(running, windowMs, () => CALL_AGAIN);
    }
    const job: Job = { done: Deferred.makeUnsafe(), detached: false };
    jobs.set(key, job);
    const stop = checks.begin(session, request.id);
    const command = String(at(request.args, "command"));
    const work = Effect.flatMap(Clock.currentTimeMillis, (now) =>
      runCheck(host, worker ? needs : { ...needs, ...needs.lasting }, session, request.args, now + LIMIT_MS, stop),
    ).pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          checks.end(request.id);
          jobs.delete(key);
          Deferred.doneUnsafe(job.done, exit);
          // Interrupted only when the host quits, which keeps nothing to deliver to.
          return job.detached ? deliver(session, command, Deferred.await(job.done)) : Effect.void;
        }),
      ),
      Effect.ignore,
    );
    return Effect.forkIn(work, scope, { startImmediately: true }).pipe(
      Effect.andThen(
        waitFor(job, windowMs, () => {
          job.detached = !worker;
          return worker ? CALL_AGAIN : DELIVERED;
        }),
      ),
    );
  };

  const close = Effect.suspend(() => {
    for (const job of jobs.values()) job.detached = false;
    return Scope.close(scope, Exit.void);
  });

  return { run, close };
}
