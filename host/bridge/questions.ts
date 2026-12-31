/** Questions m4code itself puts to the user in a session's chat: the `ask_user` tools, the cards for a password or key, and its approvals. */
import { Deferred, Effect } from "effect";

import type { PendingRequest } from "@/protocol/PendingRequest";

import { word } from "../agents/args.ts";
import { type Failure, failure } from "../base/errors.ts";
import { at, list, text } from "../base/json.ts";
import { OneShot } from "../base/one-shot.ts";
import { v7 } from "../base/uuid.ts";
import { type Approvals, approvalQuestion, awaitApproval } from "../checks/approval.ts";
import { CANCELLED } from "../checks/checks.ts";
import type { SecretAsked } from "../checks/with-secret.ts";
import type { Host } from "../host.ts";
import { DETACHED_ASK } from "../mcp/files.ts";
import type { Answers } from "../session/rules.ts";

const NOBODY = "This session is not running, so nobody can see a question.";
const TOO_LATE = "This session stopped before the question could be shown.";
export const SECRET_DECLINED = "The user declined, or the request was closed. The command did not run. Don't ask for the secret in chat or another way.";
const SECRET_TIMED_OUT =
  "The user didn't answer in time, and the card is closed. The command did not run. Don't ask for the secret in chat; call the tool again only if it is still needed.";
const NO_OPTIONS = "Give at least one option in `options`.";

type Question = Extract<PendingRequest, { readonly kind: "question" }>;

/** The `ask_user` arguments as a one-field question whose option values are their labels, so the answer reads back. */
export function questionOf(args: unknown, id: string): Question | Failure {
  const title = word(args, "question");
  if (title === null) return failure("Give a non-empty `question`.");
  const options = list(at(args, "options")).flatMap((option) => {
    const label = (text(at(option, "label")) ?? text(option))?.trim();
    const description = text(at(option, "description"))?.trim() || null;
    return label ? [{ value: label, label, description }] : [];
  });
  if (options.length === 0) return failure(NO_OPTIONS);
  const kind = at(args, "multi_select") === true ? "MultiChoice" : "Choice";
  return { kind: "question", id, title, fields: [{ title, field: "answer", kind, options, note: { field: "other", value: null } }] };
}

function chosen(answers: Answers): string | Failure {
  const answer = at(answers, "answer");
  const parts = (Array.isArray(answer) ? answer : [answer]).filter(
    (one): one is string => typeof one === "string" && one !== "",
  );
  const other = at(answers, "other");
  const custom = typeof other === "string" ? other.trim() : "";
  if (custom !== "") parts.push(custom);
  return parts.length > 0 ? parts.join(", ") : failure("The user answered with nothing selected.");
}

export function questions(host: Host) {
  /** Puts `shown` to the user of a running session. */
  const show = (
    session: string,
    shown: PendingRequest,
    reply: OneShot<Answers> | null,
    otherwise: readonly [string, string],
    lasting = false,
  ) => {
    const running = host.sessions.running(session);
    if (running === null) return failure(otherwise[0]);
    const asker = reply === null ? ({ kind: "message" } as const) : ({ kind: "tool", reply, lasting } as const);
    return running.send({ type: "ask", shown, asker }) ? running : failure(otherwise[1]);
  };

  /**
   * `ask_user`: shows the question at once, so that word of the asker giving up always finds it, and answers with the
   * wait for the user. One that runs out of time stays open, and the answer then comes as the user's message.
   */
  const askUser = (session: string, args: unknown, deadlineMs: number, id: string): Effect.Effect<string, Failure> => {
    const shown = questionOf(args, id);
    if (shown instanceof Error) return Effect.fail(shown);
    const reply = new OneShot<Answers>();
    const running = show(session, shown, reply, [NOBODY, TOO_LATE]);
    if (running instanceof Error) return Effect.fail(running);
    return reply.wait.pipe(
      Effect.timeoutOrElse({
        duration: Math.max(deadlineMs - Date.now(), 0),
        orElse: () =>
          Effect.andThen(
            Effect.sync(() => void running.send({ type: "defer", requestId: id })),
            Effect.fail(failure(DETACHED_ASK)),
          ),
      }),
      Effect.flatMap((answers) => {
        if (answers === null) return Effect.fail(failure("The user dismissed the question."));
        const answer = chosen(answers);
        return typeof answer === "string" ? Effect.succeed(answer) : Effect.fail(answer);
      }),
    );
  };

  /**
   * The card of `run_as_admin` and `run_with_secret`, answered with what the user typed. Unlike a question it closes when
   * time runs out: a late answer has nowhere to go but the conversation.
   */
  const askSecret = (session: string, id: string, asked: SecretAsked, patienceMs: number, stop: Deferred.Deferred<void>, lasting: boolean): Effect.Effect<string, Failure> => {
    if (Deferred.isDoneUnsafe(stop)) return Effect.fail(failure(CANCELLED));
    if (patienceMs <= 0) return Effect.fail(failure(SECRET_TIMED_OUT));
    const { title, reason, ...secret } = asked;
    const shown: Question = { kind: "question", id, title, fields: [{ title: reason, field: "answer", kind: { Secret: secret }, options: [], note: null }] };
    const reply = new OneShot<Answers>();
    const running = show(session, shown, reply, [NOBODY, TOO_LATE], lasting);
    if (running instanceof Error) return Effect.fail(running);
    const stopped = Deferred.await(stop).pipe(
      Effect.andThen(Effect.sync(() => void running.send({ type: "answer", requestId: id, answers: null }))),
      Effect.andThen(Effect.fail(failure(CANCELLED))),
    );
    return Effect.raceFirst(reply.wait, stopped).pipe(
      Effect.timeoutOrElse({
        duration: Math.max(patienceMs, 0),
        orElse: () =>
          Effect.andThen(
            Effect.sync(() => void running.send({ type: "answer", requestId: id, answers: null })),
            Effect.fail(failure(SECRET_TIMED_OUT)),
          ),
      }),
      Effect.flatMap((answers) => {
        // Stopped meanwhile wins over an answer.
        if (Deferred.isDoneUnsafe(stop)) return Effect.fail(failure(CANCELLED));
        if (answers === null) return Effect.fail(failure(SECRET_DECLINED));
        const value = at(answers, "answer");
        if (typeof value !== "string" || value === "") return Effect.fail(failure("The user left it empty. The command did not run."));
        return Effect.succeed(value);
      }),
    );
  };

  /** The card of `run_as_admin` on Windows, which asks for no password: Windows does, on that PC. */
  const askAdmin = (session: string, asked: SecretAsked, patienceMs: number, stop: Deferred.Deferred<void>, lasting: boolean): Effect.Effect<void, Failure> => {
    const detail = `${asked.reason}\n\n${asked.command}\n\nIn ${asked.folder}`;
    const shown = approvalQuestion(asked.title, detail, "Windows then asks for the administrator on that PC.", "Do not run this command.");
    const { approve, withdraw } = approvals(lasting);
    // Closed rather than left open when time runs out: an answer after that would allow nothing.
    return awaitApproval({ approve, withdraw, defer: withdraw }, session, shown, stop, Math.max(patienceMs, 0)).pipe(
      Effect.flatMap((verdict) => {
        if (verdict === "allowed") return Effect.void;
        if (verdict === "timedOut") return Effect.fail(failure(SECRET_TIMED_OUT));
        return Effect.fail(failure(verdict === "cancelled" ? CANCELLED : SECRET_DECLINED));
      }),
    );
  };

  /** `ask_user_async`: shows the question and returns at once. */
  const askLater = (session: string, args: unknown): Effect.Effect<string, Failure> =>
    Effect.suspend(() => {
      const shown = questionOf(args, v7());
      if (shown instanceof Error) return Effect.fail(shown);
      const running = show(session, shown, null, [NOBODY, TOO_LATE]);
      if (running instanceof Error) return Effect.fail(running);
      return Effect.succeed(
        "The question is showing in m4code. The user's answer will reach you as their next message, quoting the question; don't ask again. Until then don't act on a guessed choice: do only work that doesn't need it, or end your turn.",
      );
    });

  /** How an approval is asked for, by `run_check` and before reaching another session. Only an explicit "allow" allows. */
  const approvals = (lasting: boolean): Approvals => ({
    approve: (session, question) =>
      Effect.suspend(() => {
        const reply = new OneShot<Answers>();
        const refusals = [
          "This session is not running, so command approval cannot be requested.",
          "This session stopped before command approval could be requested.",
        ] as const;
        const running = show(session, question, reply, refusals, lasting);
        if (running instanceof Error) return Effect.fail(running);
        return Effect.map(reply.wait, (answers) => (answers === null ? null : at(answers, "answer") === "allow"));
      }),
    withdraw: (session, questionId) =>
      void host.sessions.tellRunning(session, { type: "answer", requestId: questionId, answers: null }),
    defer: (session, questionId) => void host.sessions.tellRunning(session, { type: "defer", requestId: questionId }),
  });

  // A check that outlasts its call asks on after the turn that started it has ended.
  return { askUser, askLater, askSecret, askAdmin, approval: approvals(false), lastingApproval: approvals(true) };
}
