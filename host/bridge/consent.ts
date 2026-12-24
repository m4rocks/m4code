/**
 * What a Read Only session's agent may not do on its own: anything through m4code's tools that makes another session,
 * one that can write, exist or run. The user is asked first, here and nowhere else.
 *
 * The desktop whose session asks is the one that asks the user, before it forwards a call: a linked desktop cannot know
 * what the sender's session may do, so it takes a forwarded call as already allowed.
 */
import { Deferred, Effect } from "effect";

import type { Permission } from "@/protocol/Permission";

import { type Failure, failure } from "../base/errors.ts";
import { type Approvals, approvalQuestion, awaitApproval, type Verdict } from "../checks/approval.ts";
import type { Host } from "../host.ts";

/** The permission of the session a call affects. `unknown`: it is on a linked desktop. Null: it has none of its own. */
export type Reach = Permission | "unknown" | null;

export interface Action {
  /** `start` and `move` make a session; the others reach one that exists. */
  readonly kind: "start" | "move" | "message" | "handoff" | "reopen";
  readonly permission: Reach;
  /** Completes "Allow this Read Only session to …?". */
  readonly headline: string;
  /** What exactly, and on which session or project. */
  readonly detail: string;
  /** The message that goes with it, shown in full. */
  readonly message: string | null;
}

/** Passes, or fails with why nothing was done. Call it right before the effect, with a `describe` that reads the state as
 * it is now: it is read again once the user has answered. */
export type Gate = (describe: () => Action) => Effect.Effect<void, Failure>;

/** For a call a linked desktop forwards: it asked its own user before sending it. */
export const ALREADY_ALLOWED: Gate = () => Effect.void;

/**
 * The rule. Making a session is always asked about. Reaching one is not, only when it is known to be Read Only itself;
 * a session with no permission set may run in a mode that writes.
 */
export const needsUser = (asker: Permission, action: Pick<Action, "kind" | "permission">): boolean =>
  asker === "read-only" && (action.kind === "start" || action.kind === "move" || action.permission !== "read-only");

const LABELS: Readonly<Record<Permission, string>> = { "read-only": "Read Only", auto: "Auto", "full-access": "Full Access" };

function permissionLine({ kind, permission }: Action): string {
  if (permission === "unknown") return "Its permission is not known from this computer.";
  if (kind === "start") {
    return permission === null
      ? "It gets your agent's default permission, which may be able to write."
      : `It gets your default permission: ${LABELS[permission]}.`;
  }
  return permission === null ? "It has no permission set, so it may be able to write." : `Its permission: ${LABELS[permission]}.`;
}

const textOf = (action: Action): string =>
  [action.detail, permissionLine(action), ...(action.message === null ? [] : [`\nMessage:\n${action.message}`])].join("\n");

export const DISMISSED = "The question was closed before the user answered, so nothing was done.";
const REFUSALS: Readonly<Record<Exclude<Verdict, "allowed">, string>> = {
  declined: "The user declined, so nothing was done. Do not retry it or work around it.",
  dismissed: DISMISSED,
  timedOut: "The user did not answer in time, so nothing was done.",
  cancelled: "The request was cancelled, so nothing was done.",
};
const NOBODY = "This session is Read Only and the user cannot be asked right now, so nothing was done.";
const CHANGED = "What the user was asked to allow changed while the question was open, so nothing was done. Call again.";

export interface GateNeeds {
  readonly approvals: Approvals;
  /** The session whose agent called. */
  readonly asking: string;
  /** Done when the call is given up or the session is stopped. */
  readonly stop: Deferred.Deferred<void>;
  /** When the tool's answer is due, in milliseconds. */
  readonly deadline: number;
}

export const gateFor =
  (host: Host, { approvals, asking, stop, deadline }: GateNeeds): Gate =>
  (describe) =>
    Effect.gen(function* () {
      const session = host.db.thread(asking);
      if (session === null) return yield* failure(NOBODY);
      const permission = session.permission ?? host.settings.current.new_session.permission_mode ?? "read-only";
      const action = describe();
      if (!needsUser(permission, action)) return;
      const shown = textOf(action);
      const question = approvalQuestion(
        `Allow this Read Only session to ${action.headline}?`,
        shown,
        "Do exactly what is shown here, this one time.",
        "Do nothing.",
      );
      const patience = deadline - Date.now();
      if (patience <= 0) return yield* failure(REFUSALS.timedOut);
      const verdict = yield* awaitApproval(approvals, asking, question, stop, patience).pipe(
        Effect.mapError(() => failure(NOBODY)),
      );
      if (verdict !== "allowed") return yield* failure(REFUSALS[verdict]);
      // The answer decides only for what was shown.
      if (textOf(describe()) !== shown) return yield* failure(CHANGED);
    });
