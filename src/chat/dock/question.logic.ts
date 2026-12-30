import type { ElicitationField } from "@/protocol/ElicitationField";
import type { ElicitationKind } from "@/protocol/ElicitationKind";
import type { PendingRequest } from "@/protocol/PendingRequest";

export const isSecret = (kind: ElicitationKind): kind is Extract<ElicitationKind, { Secret: unknown }> =>
  typeof kind === "object" && "Secret" in kind;

export const asksSecret = (request: PendingRequest): boolean =>
  request.kind === "question" && request.fields.some((field) => isSecret(field.kind));

/**
 * The field a message typed under a question answers: the only one it asks, when it takes an answer of the user's own.
 * With several questions, or several options to tick, the card keeps its own field, or a message would drop the rest.
 */
export function ownAnswerField(request: PendingRequest | undefined): string | null {
  if (request?.kind !== "question" || request.fields.length !== 1) return null;
  const [field] = request.fields;
  return field!.kind === "Choice" && field!.note ? field!.field : null;
}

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
    const note = field.note;
    const custom = note && answers[note.field];
    if (note && typeof custom === "string" && custom.trim()) {
      // The host maps a free-form choice onto its ACP note. Multi-select keeps any checked options too.
      if (field.kind === "Choice") {
        out[field.field] = custom;
        continue;
      }
      out[note.field] = custom;
    }
    const value = answers[field.field];
    if (value === undefined) {
      if (field.kind === "Boolean") out[field.field] = false;
      continue;
    }
    // A password may be only spaces.
    if (typeof value === "string" && (isSecret(field.kind) ? value : value.trim()).length === 0) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[field.field] = value;
  }
  return out;
}
