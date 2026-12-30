import type { Entry } from "@/protocol/Entry";

import { closesFence, fenceMarker } from "./markdown.logic";

/**
 * Native follow-up suggestions parsed from fenced `suggestions` blocks in assistant replies.
 *
 * Models optionally append a tiny fenced block at the end of their reply:
 *
 * ```suggestions
 * [{"label":"Commit & push","text":"Commit and push these changes."}]
 * ```
 *
 * m4code strips the block from the rendered chat message and displays the items as native chips above the composer
 * until the next turn starts.
 */

export interface Suggestion {
  label: string;
  text: string;
  /** What the chip does instead of sending `text`: `fresh` continues the session in a fresh linked one. */
  action?: "fresh";
}

const FRESH_ACTIONS = new Set(["fresh", "continue-fresh", "continue_fresh", "continue-in-fresh-session"]);

const SUGGESTIONS_LANGUAGES = new Set(["suggestions", "followups", "follow-ups", "suggested-replies"]);
const MAX_SUGGESTIONS = 4;

/** Each line of a reply, and whether it marks a suggestions fence, sits in one, or belongs to the rest of the reply. */
function taggedLines(markdown: string): { line: string; part: "mark" | "body" | "reply" }[] {
  let open: ReturnType<typeof fenceMarker> = null;
  let suggesting = false;
  return markdown.split(/\r?\n/).map((line) => {
    const fence = fenceMarker(line);
    if (open === null) {
      open = fence;
      suggesting = fence !== null && SUGGESTIONS_LANGUAGES.has(fence.info.split(/\s+/)[0]!.toLowerCase());
      return { line, part: suggesting ? "mark" : "reply" };
    }
    const closes = closesFence(fence, open);
    if (closes) open = null;
    return { line, part: !suggesting ? "reply" : closes ? "mark" : "body" };
  });
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseJsonItem(item: unknown): Suggestion | null {
  const plain = asNonEmptyString(item);
  if (plain !== null) return { label: plain, text: plain };
  if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  const rawLabel = asNonEmptyString(record.label) ?? asNonEmptyString(record.title);
  const rawText =
    asNonEmptyString(record.text) ??
    asNonEmptyString(record.message) ??
    asNonEmptyString(record.prompt);
  const label = rawLabel ?? rawText;
  const text = rawText ?? rawLabel;
  if (label === null || text === null) return null;
  const fresh = FRESH_ACTIONS.has(asNonEmptyString(record.action)?.toLowerCase() ?? "");
  return fresh ? { label, text, action: "fresh" } : { label, text };
}

function parseSuggestionBody(body: string): Suggestion[] {
  const trimmed = body.trim();
  if (trimmed.length === 0) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const { suggestions, items } = parsed as Record<string, unknown>;
      const list = [parsed, suggestions, items].find(Array.isArray) ?? [parsed];
      return list.flatMap((item) => parseJsonItem(item) ?? []);
    } catch {
      // Incomplete or malformed JSON — don't treat JSON syntax lines as plain-text suggestions.
      return [];
    }
  }

  const out: Suggestion[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const cleaned = rawLine.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
    const [label, ...rest] = cleaned.split("|");
    if (label!.trim() !== "") out.push({ label: label!.trim(), text: rest.join("|").trim() || label!.trim() });
  }
  return out;
}

/** Extracts native suggestions from fenced `suggestions` blocks in a markdown reply. */
export function extractSuggestions(markdown: string): Suggestion[] {
  const bodies: string[][] = [];
  for (const { line, part } of taggedLines(markdown)) {
    if (part === "mark") bodies.push([]);
    else if (part === "body") bodies.at(-1)!.push(line);
  }
  const found = new Map<string, Suggestion>();
  for (const item of bodies.flatMap((body) => parseSuggestionBody(body.join("\n")))) {
    const key = `${item.label.toLowerCase()}\u0000${item.text.toLowerCase()}\u0000${item.action ?? ""}`;
    if (!found.has(key)) found.set(key, item);
  }
  return [...found.values()].slice(0, MAX_SUGGESTIONS);
}

/** Removes fenced `suggestions` blocks from assistant markdown (including an open fence while streaming). */
export function stripSuggestionsFences(markdown: string): string {
  if (!markdown.includes("```") && !markdown.includes("~~~")) return markdown;
  if (!/(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*(?:suggestions|followups|follow-ups|suggested-replies)\b/i.test(markdown)) {
    return markdown;
  }
  return taggedLines(markdown)
    .filter(({ part }) => part === "reply")
    .map(({ line }) => line)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

/**
 * Active suggestions for the conversation's dock: taken from the latest assistant message after the most recent user
 * message. Returns an empty list once the user has sent another message.
 */
export function suggestionsFromEntries(entries: readonly Entry[]): Suggestion[] {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if ("User" in entry) return [];
    if ("Agent" in entry) {
      const suggestions = extractSuggestions(entry.Agent);
      if (suggestions.length > 0) return suggestions;
    }
  }
  return [];
}
