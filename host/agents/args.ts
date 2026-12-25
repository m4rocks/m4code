import { type Failure, failure } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { charCount } from "../base/text.ts";
import type { Host } from "../host.ts";
import type { EntryOrigin } from "@/protocol/EntryOrigin";

/** Reading what an agent passed to one of m4code's tools. */

/** Characters in a task given to another session. */
export const MAX_PROMPT = 20_000;

/** A text argument, trimmed. Models often send null or "" for one they leave out. */
export const word = (args: unknown, name: string): string | null => text(at(args, name))?.trim() || null;

export function promptIn(args: unknown): string | Failure {
  const prompt = word(args, "prompt");
  if (prompt === null) return failure("Write the task in `prompt`.");
  if (charCount(prompt) > MAX_PROMPT) {
    return failure(`The prompt is too long (${MAX_PROMPT} characters at most). Write the details to a file and point to it.`);
  }
  return prompt;
}

/** How long an answer may still take, in milliseconds like the deadline: the tool's caller gives up at its deadline, so it comes a little before. */
export const timeLeft = (deadline: number, now = Date.now()): number => Math.max(deadline - now - 2_000, 0);

/** Where a message one session sends another came from. */
export function originOf(host: Host, asking: string): EntryOrigin | null {
  const thread = host.db.thread(asking);
  return thread === null ? null : { kind: "session", id: thread.id, title: thread.title };
}
