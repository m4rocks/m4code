import type { ElicitationField } from "@/protocol/ElicitationField";
import type { PendingRequest } from "@/protocol/PendingRequest";

import { accept, cancel } from "../harness/acp/elicitation.ts";
import { permissionOutcome } from "../harness/acp/messages.ts";
import type { Asker } from "./handle.ts";
import { type Answers, formContent } from "./rules.ts";

/** A request someone made and is waiting on. */
export interface Waiting {
  readonly shown: PendingRequest;
  /** The agent's own id for it, when the agent asked. */
  readonly acpId: unknown;
  readonly fields: readonly ElicitationField[];
  asker: Asker;
}

/** What waits for the user: the agent's permission prompts and questions, and those of m4code's own tools. */
export class Questions {
  #waiting: Waiting[] = [];
  readonly #respond: (id: unknown, reply: unknown) => void;

  constructor(respond: (id: unknown, reply: unknown) => void) {
    this.#respond = respond;
  }

  get isEmpty(): boolean {
    return this.#waiting.length === 0;
  }

  get shown(): PendingRequest[] {
    return this.#waiting.map(({ shown, asker }) =>
      shown.kind === "question" && asker.kind === "tool" && asker.lasting === true
        ? { ...shown, lasting: true }
        : shown,
    );
  }

  add(waiting: Waiting): void {
    this.#waiting.push(waiting);
  }

  find(requestId: string): Waiting | undefined {
    return this.#waiting.find((waiting) => waiting.shown.id === requestId);
  }

  /** Take the request the user just answered, if it is still open. */
  take(requestId: string): Waiting | undefined {
    const waiting = this.find(requestId);
    this.#waiting = this.#waiting.filter((other) => other !== waiting);
    return waiting;
  }

  approve(waiting: Waiting, optionId: string | null): void {
    this.#respond(waiting.acpId, permissionOutcome(optionId));
  }

  answer(waiting: Waiting, answers: Answers | null): void {
    this.#respond(waiting.acpId, answers === null ? cancel() : accept(formContent(waiting.fields, answers)));
  }

  /**
   * Cancel every request the turn was waiting on. A tool's own question is dismissed by dropping its reply; one answered
   * by a later message stays open.
   */
  dismiss(): void {
    const outlives = ({ asker }: Waiting) => asker.kind === "message" || (asker.kind === "tool" && asker.lasting === true);
    const dropped = this.#waiting.filter((waiting) => !outlives(waiting));
    this.#waiting = this.#waiting.filter(outlives);
    for (const { asker, shown, acpId } of dropped) {
      if (asker.kind === "tool") asker.reply.drop();
      else this.#respond(acpId, shown.kind === "permission" ? permissionOutcome(null) : cancel());
    }
  }

  /**
   * Dismiss every open question, as a new user message moves past it. Permission requests and lasting tool approvals stay.
   * Whether anything was dismissed.
   */
  dismissQuestions(): boolean {
    const outlives = ({ shown, asker }: Waiting) =>
      shown.kind !== "question" || (asker.kind === "tool" && asker.lasting === true);
    const dropped = this.#waiting.filter((waiting) => !outlives(waiting));
    this.#waiting = this.#waiting.filter(outlives);
    for (const { asker, acpId } of dropped) {
      if (asker.kind === "tool") asker.reply.drop();
      else if (asker.kind === "agent") this.#respond(acpId, cancel());
    }
    return dropped.length > 0;
  }

  /** Forget them all: the agent that asked is gone. */
  clear(): void {
    for (const { asker } of this.#waiting) if (asker.kind === "tool") asker.reply.drop();
    this.#waiting = [];
  }
}
