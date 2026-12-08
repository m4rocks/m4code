import type { ElicitationField } from "@/protocol/ElicitationField";

/** One answer to an ACP form elicitation, in the three shapes a field can take. */
export type Answer = string | string[] | boolean;

/**
 * The answers to send back. Empty text and empty choices are left out so the agent sees "not answered", but a
 * switch always has a position: an untouched Boolean field is `false`, because the form draws it off and sending
 * nothing would hide a deliberate "no".
 */
export function collectAnswers(
  fields: ElicitationField[],
  answers: Record<string, Answer>,
): Record<string, Answer> {
  const out: Record<string, Answer> = {};
  for (const field of fields) {
    const value = answers[field.field];
    if (value === undefined) {
      if (field.kind === "Boolean") out[field.field] = false;
      continue;
    }
    if (typeof value === "string" && value.trim().length === 0) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[field.field] = value;
  }
  return out;
}
