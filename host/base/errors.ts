import { Data } from "effect";

import type { ErrorCode } from "@/protocol/ErrorCode";

/** Something went wrong, said in words the user can read. What a method that is not about the protocol fails with. */
export class Failure extends Data.TaggedError("Failure")<{ readonly message: string; readonly cause?: unknown }> {}

/** A refusal a client gets as it is: the code it can act on and the words it shows. */
export class RpcError extends Data.TaggedError("RpcError")<{ readonly code: ErrorCode; readonly message: string }> {}

export const failure = (message: string, cause?: unknown): Failure =>
  new Failure(cause === undefined ? { message } : { message, cause });

export const refuse = (code: ErrorCode, message: string): RpcError => new RpcError({ code, message });

/** The words of anything thrown, for a message that adds what was being done. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
