import type { ElicitationField } from "@/protocol/ElicitationField";
import type { ElicitationKind } from "@/protocol/ElicitationKind";
import type { ElicitationNote } from "@/protocol/ElicitationNote";
import type { ElicitationOption } from "@/protocol/ElicitationOption";

import { at, isObject, list, text } from "../../base/json.ts";

/** Questions an agent asks through a form, and the answers in the shape it wants. */

export const accept = (content: Readonly<Record<string, unknown>>) => ({ action: "accept", content });
export const cancel = () => ({ action: "cancel" });
export const decline = () => ({ action: "decline" });

/** Given a form field's name and schema, the field it holds a typed answer to and the value that field then takes. */
export type NoteField = (field: string, schema: unknown) => readonly [of: string, value: string | null] | null;

/** How the options picked for a field are written into the answer. */
export function toJsonValue(kind: ElicitationKind, selected: readonly string[]): unknown {
  const first = selected[0] ?? "";
  if (kind === "Text" || kind === "Choice") return first;
  if (kind === "MultiChoice") return selected;
  if (kind === "Boolean") return first === "true";
  if ("Secret" in kind) return first;
  const typed = first.trim();
  const looksRight = kind.Number.whole ? /^[+-]?\d+$/ : /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
  // What is not a number goes as typed, so the agent can say what is wrong with it.
  return looksRight.test(typed) ? Number(typed) : typed;
}

const filled = (value: unknown): string | null => (text(value)?.trim() ? text(value) : null);

function titledOptions(entries: readonly unknown[]): ElicitationOption[] {
  return entries.flatMap((item) => {
    const value = text(at(item, "const"));
    if (value === null) return [];
    return [{ value, label: filled(at(item, "title")) ?? value, description: filled(at(item, "description")) }];
  });
}

function namedOptions(entries: readonly unknown[], names: unknown): ElicitationOption[] {
  return entries.flatMap((entry, index) => {
    const value = text(entry);
    return value === null ? [] : [{ value, label: filled(at(names, index)) ?? value, description: null }];
  });
}

function optionsOf(titled: unknown, schema: unknown): ElicitationOption[] {
  return Array.isArray(titled) ? titledOptions(titled) : namedOptions(list(at(schema, "enum")), at(schema, "enumNames"));
}

const YES_NO: readonly ElicitationOption[] = [
  { value: "true", label: "Yes", description: null },
  { value: "false", label: "No", description: null },
];
const SKIP: ElicitationOption = { value: "", label: "Skip", description: null };

/** How a field is asked, or null when m4code cannot ask it. */
function question(schema: unknown, required: boolean): Pick<ElicitationField, "kind" | "options"> | null {
  switch (at(schema, "type")) {
    case "string": {
      if (at(schema, "oneOf") === undefined && at(schema, "enum") === undefined) return { kind: "Text", options: required ? [] : [SKIP] };
      const options = optionsOf(at(schema, "oneOf"), schema);
      return options.length === 0 ? null : { kind: "Choice", options };
    }
    case "number":
      return { kind: { Number: { whole: false } }, options: [] };
    case "integer":
      return { kind: { Number: { whole: true } }, options: [] };
    case "array": {
      const items = at(schema, "items");
      const options = optionsOf(at(items, "anyOf"), items);
      return options.length === 0 ? null : { kind: "MultiChoice", options };
    }
    case "boolean":
      return { kind: "Boolean", options: [...YES_NO] };
    default:
      return null;
  }
}

/**
 * The questions of an ACP form elicitation request, with the fields the user types into. `note` names the fields that
 * hold a typed answer to another; they are not questions of their own.
 */
export function parseElicitation(params: unknown, note: NoteField): ElicitationField[] {
  const mode = text(at(params, "mode"));
  const properties = at(params, "requestedSchema", "properties");
  if ((mode !== null && mode !== "form") || !isObject(properties)) return [];
  const fields = Object.entries(properties);
  const notes = new Map<string, ElicitationNote>();
  for (const [field, schema] of fields) {
    const found = note(field, schema);
    if (found !== null && Object.hasOwn(properties, found[0])) notes.set(found[0], { field, value: found[1] });
  }
  const noteFields = new Set([...notes.values()].map((entry) => entry.field));
  const message = text(at(params, "message"))?.trim() || null;
  const required = new Set(list(at(params, "requestedSchema", "required")));
  return fields.flatMap(([field, schema]) => {
    const asked = noteFields.has(field) ? null : question(schema, required.has(field));
    if (asked === null) return [];
    const own = (text(at(schema, "title")) ?? text(at(schema, "description")))?.trim() || null;
    const title = (fields.length > 1 ? (own ?? message) : (message ?? own)) ?? "The agent has a question";
    return [{ title, field, kind: asked.kind, options: asked.options, note: notes.get(field) ?? null }];
  });
}
