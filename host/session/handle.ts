import { Effect, Option } from "effect";

import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { Permission } from "@/protocol/Permission";
import type { PlanItem } from "@/protocol/PlanItem";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadState } from "@/protocol/ThreadState";

import { OneShot } from "../base/one-shot.ts";
import type { AgentNews } from "./agent.ts";
import type { Mailbox } from "./mailbox.ts";
import type { Answers } from "./rules.ts";

/** Who reads the answer to a request. */
export type Asker =
  /** The agent, over ACP. */
  | { readonly kind: "agent" }
  /** One of m4code's own tools, waiting on the answer (`ask_user`). A dismissal or an interrupt drops it. */
  | { readonly kind: "tool"; readonly reply: OneShot<Answers>; readonly lasting?: boolean }
  /** Nobody waits: the answer reaches the agent as the user's next message (`ask_user_async`, or an `ask_user` that
   * stopped waiting). Such a question outlives the turn that asked it. */
  | { readonly kind: "message" };

/** What the host can ask of a running session. */
export type SessionCommand =
  /** End the session if nothing is going on in it. Answers whether it does. */
  | { readonly type: "stopIfIdle"; readonly reply: OneShot<boolean> }
  /** Ask the agent for a hand-off summary, while it still remembers. */
  | { readonly type: "brief"; readonly reply: OneShot<string> }
  /** The one who asked for the brief stopped waiting: end it if it is what runs, and never a turn of the user's. */
  | { readonly type: "stopBrief" }
  /** `unasked` is a message nobody chose to send at this moment: it cancels or ends no turn, dismisses no question and
   * starts no queue the user stopped. It waits in the queue instead. */
  | { readonly type: "send"; readonly message: QueuedMessage; readonly steer: boolean; readonly unasked?: boolean }
  | { readonly type: "interrupt" }
  /** Only decline a specific outstanding request; never grant a permission on the parent's behalf. */
  | { readonly type: "redirectChild"; readonly requestId: string; readonly message: QueuedMessage; readonly accepted: OneShot<boolean> }
  | { readonly type: "approve"; readonly requestId: string; readonly optionId: string | null }
  | { readonly type: "answer"; readonly requestId: string; readonly answers: Answers | null }
  | { readonly type: "setOption"; readonly category: string; readonly value: string }
  | { readonly type: "setPermission"; readonly permission: Permission }
  /** Whether it may write only in its project changed, in its row. */
  | { readonly type: "setProjectOnly" }
  | { readonly type: "compact" }
  | { readonly type: "removeQueued"; readonly id: string }
  | { readonly type: "sendQueued"; readonly id: string }
  /** Deferred work that held the queue is done: send `message`, if any, ahead of everything waiting, then carry on. */
  | { readonly type: "release"; readonly message: QueuedMessage | null }
  /** Cut the conversation to `length` entries (a rewind); the agent's own history is reset with a fresh session. */
  | { readonly type: "truncate"; readonly length: number }
  /** A question from one of m4code's own tools, not from the agent. */
  | { readonly type: "ask"; readonly shown: PendingRequest; readonly asker: Asker }
  /** An `ask_user` question whose tool stopped waiting: it stays open and its answer goes out as the user's message. */
  | { readonly type: "defer"; readonly requestId: string }
  | { readonly type: "progress"; readonly startedAt: number; readonly plan: PlanItem[]; readonly reply: OneShot<boolean> }
  | { readonly type: "snapshot"; readonly reply: OneShot<Snapshot> }
  /** Rename the live session in its harness, where the harness can. `fromPrompt` marks a title settled from the first
   * prompt, which only an agent that opted in is told. */
  | { readonly type: "rename"; readonly title: string; readonly fromPrompt: boolean }
  | { readonly type: "notice"; readonly text: string }
  | { readonly type: "subagentNotice"; readonly text: string; readonly threadId: string }
  /** A subagent's report the parent should hear now: steered into the running turn where the harness can take it without
   * an interrupt, with `notice` as the line the timeline shows; queued like any message otherwise. */
  | { readonly type: "reportLive"; readonly message: QueuedMessage; readonly notice: string | null }
  | { readonly type: "stop"; readonly reason: string | null };

/** The conversation as a running session holds it, which is newer than the store by up to one save. */
export interface Snapshot {
  readonly entries: readonly Entry[];
  readonly origins: readonly (EntryOrigin | null)[];
  readonly state: ThreadState;
  /** True when every in-memory entry matches what is already saved in SQLite. */
  readonly saved: boolean;
}

/**
 * How long a reader waits for a busy session before it reads the store instead. A session still opening its agent, or
 * taking a checkpoint, answers late; the store is current for those, since nothing has streamed since its save.
 */
const SNAPSHOT_WAIT = "250 millis";

export type SessionMailbox = Mailbox<SessionCommand, AgentNews>;

/** What the rest of the host holds of a running session. */
export class SessionHandle {
  readonly #mailbox: SessionMailbox;
  /** Fires once the session has saved its work and let go of its thread. */
  readonly ended: Effect.Effect<void>;

  constructor(mailbox: SessionMailbox, ended: Effect.Effect<void>) {
    this.#mailbox = mailbox;
    this.ended = ended;
  }

  /** False when the session has already let go of its thread, and will not see the command. */
  send(command: SessionCommand): boolean {
    return this.#mailbox.command(command);
  }

  get isClosed(): boolean {
    return this.#mailbox.isClosed;
  }

  /** End the session unless something is going on in it. Whether it is gone. */
  get stopIfIdle(): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      const reply = new OneShot<boolean>();
      if (!this.send({ type: "stopIfIdle", reply })) return Effect.succeed(true);
      // The answer comes before the final save.
      return Effect.flatMap(reply.wait, (idle) => (idle === true ? Effect.as(this.ended, true) : Effect.succeed(false)));
    });
  }

  /** The conversation as the session holds it now, or null when it is gone or too busy to answer in time. */
  get snapshot(): Effect.Effect<Snapshot | null> {
    return Effect.suspend(() => {
      const reply = new OneShot<Snapshot>();
      if (!this.send({ type: "snapshot", reply })) return Effect.succeed(null);
      return Effect.map(Effect.timeoutOption(reply.wait, SNAPSHOT_WAIT), Option.getOrNull);
    });
  }

  /**
   * Tell the session to stop, now. The effect ends once it has saved its work and released its thread. `reason` is
   * recorded on the thread if a turn was still active ("Timed out" for a bounded worker).
   */
  stop(reason: string | null = null): Effect.Effect<void> {
    this.send({ type: "stop", reason });
    return this.ended;
  }
}
