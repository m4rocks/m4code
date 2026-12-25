/**
 * Asking the user to allow one thing, once: what `run_check` asks before a command, and what a Read Only session asks
 * before its agent reaches another session. Only an explicit "allow" allows; there is no "always".
 */
import { Deferred, Effect, Option } from "effect";

import type { PendingRequest } from "@/protocol/PendingRequest";

import type { Failure } from "../base/errors.ts";
import { v7 } from "../base/uuid.ts";

export interface Approvals {
  /** Shows the question in the session and waits for the answer: whether it was allowed, or null when it was dismissed. */
  readonly approve: (session: string, question: PendingRequest) => Effect.Effect<boolean | null, Failure>;
  /** Takes the question away: what it asked about is gone. */
  readonly withdraw: (session: string, questionId: string) => void;
  /** Leaves the question open for the user, though nobody waits for the answer any more. */
  readonly defer: (session: string, questionId: string) => void;
}

/**
 * `title` is one short line, which also goes into the session list and notifications; `detail` is shown in full above
 * the two choices.
 */
export function approvalQuestion(title: string, detail: string, allow: string, decline: string): PendingRequest {
  const options = [
    { value: "allow", label: "Allow once", description: allow },
    { value: "decline", label: "Decline", description: decline },
  ];
  return { kind: "question", id: v7(), title, fields: [{ title: detail, field: "answer", kind: "Choice", options, note: null }] };
}

export type Verdict = "allowed" | "declined" | "dismissed" | "timedOut" | "cancelled";

/**
 * Puts `question` to the user of `session` and says what came of it. `stop` ends the wait and takes the question away;
 * out of patience, the question stays open and nothing is allowed. Fails when it cannot be shown at all.
 */
export const awaitApproval = (
  approvals: Approvals,
  session: string,
  question: PendingRequest,
  stop: Deferred.Deferred<void>,
  patienceMs: number,
): Effect.Effect<Verdict, Failure> =>
  Effect.gen(function* () {
    if (yield* Deferred.isDone(stop)) return "cancelled";
    const answered = approvals.approve(session, question).pipe(
      Effect.timeoutOption(patienceMs),
      Effect.map(
        Option.match({
          onNone: (): Verdict => "timedOut",
          onSome: (allowed): Verdict => (allowed === null ? "dismissed" : allowed ? "allowed" : "declined"),
        }),
      ),
    );
    const stopped = Effect.as(Deferred.await(stop), "cancelled" as const);
    const verdict = yield* Effect.raceFirst(answered, stopped);
    // Stopped meanwhile wins over an answer. Withdrawn only now: taking the question away answers it.
    if (yield* Deferred.isDone(stop)) {
      approvals.withdraw(session, question.id);
      return "cancelled";
    }
    if (verdict === "timedOut") approvals.defer(session, question.id);
    return verdict;
  });
