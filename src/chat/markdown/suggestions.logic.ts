import type { Entry } from "@/protocol/Entry";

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
  action?: SuggestionAction;
}

export type SuggestionAction = "fresh";

const ACTION_ALIASES: Record<string, SuggestionAction> = {
  fresh: "fresh",
  "continue-fresh": "fresh",
  "continue_fresh": "fresh",
  "continue-in-fresh-session": "fresh",
};

const SUGGESTIONS_LANGUAGES = new Set(["suggestions", "followups", "follow-ups", "suggested-replies"]);
const MAX_SUGGESTIONS = 4;

interface FenceInfo {
  marker: "`" | "~";
  length: number;
  language: string;
}

function parseOpeningFence(line: string): FenceInfo | null {
  const trimmed = line.trimStart();
  const marker = trimmed[0];
  if (marker !== "`" && marker !== "~") return null;
  let length = 0;
  while (trimmed[length] === marker) length += 1;
  if (length < 3) return null;
  const info = trimmed.slice(length).trim();
  const language = info.split(/\s+/)[0]?.toLowerCase() ?? "";
  return { marker, length, language };
}

function isClosingFence(line: string, open: FenceInfo): boolean {
  const trimmed = line.trimStart();
  if (trimmed[0] !== open.marker) return false;
  let length = 0;
  while (trimmed[length] === open.marker) length += 1;
  return length >= open.length && trimmed.slice(length).trim() === "";
}

export function isSuggestionsLanguage(language: string): boolean {
  return SUGGESTIONS_LANGUAGES.has(language.trim().toLowerCase());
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
  const rawAction = asNonEmptyString(record.action);
  const action = rawAction === null ? undefined : ACTION_ALIASES[rawAction.toLowerCase()];
  return action === undefined ? { label, text } : { label, text, action };
}

function parseSuggestionBody(body: string): Suggestion[] {
  const trimmed = body.trim();
  if (trimmed.length === 0) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      let items: unknown[];
      if (Array.isArray(parsed)) {
        items = parsed;
      } else if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        if (Array.isArray(record.suggestions)) items = record.suggestions;
        else if (Array.isArray(record.items)) items = record.items;
        else items = [parsed];
      } else {
        items = [];
      }
      return items.map(parseJsonItem).filter((s): s is Suggestion => s !== null);
    } catch {
      // Incomplete or malformed JSON — don't treat JSON syntax lines as plain-text suggestions.
      return [];
    }
  }

  const out: Suggestion[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const cleaned = rawLine.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
    if (cleaned.length === 0) continue;
    const pipe = cleaned.indexOf("|");
    if (pipe !== -1) {
      const label = cleaned.slice(0, pipe).trim();
      const text = cleaned.slice(pipe + 1).trim() || label;
      if (label.length > 0) out.push({ label, text });
    } else {
      out.push({ label: cleaned, text: cleaned });
    }
  }
  return out;
}

function dedupeAndCap(items: Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  const out: Suggestion[] = [];
  for (const item of items) {
    const key = `${item.label.toLowerCase()}\u0000${item.text.toLowerCase()}\u0000${item.action ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

/** Extracts native suggestions from fenced `suggestions` blocks in a markdown reply. */
export function extractSuggestions(markdown: string): Suggestion[] {
  const lines = markdown.split(/\r?\n/);
  let open: FenceInfo | null = null;
  let capturing = false;
  let captured: string[] = [];
  const found: Suggestion[] = [];

  for (const line of lines) {
    if (open !== null) {
      if (isClosingFence(line, open)) {
        if (capturing) {
          found.push(...parseSuggestionBody(captured.join("\n")));
          captured = [];
          capturing = false;
        }
        open = null;
      } else if (capturing) {
        captured.push(line);
      }
      continue;
    }

    const fence = parseOpeningFence(line);
    if (fence !== null) {
      open = fence;
      capturing = isSuggestionsLanguage(fence.language);
      captured = [];
    }
  }

  // Handle a model that forgot the closing fence at the end of its reply.
  if (capturing && captured.length > 0) {
    found.push(...parseSuggestionBody(captured.join("\n")));
  }

  return dedupeAndCap(found);
}

/** Removes fenced `suggestions` blocks from assistant markdown (including an open fence while streaming). */
export function stripSuggestionsFences(markdown: string): string {
  if (!/(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*(?:suggestions|followups|follow-ups|suggested-replies)\b/i.test(markdown)) {
    return markdown;
  }
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let open: FenceInfo | null = null;
  let dropping = false;

  for (const line of lines) {
    if (open !== null) {
      if (isClosingFence(line, open)) {
        if (!dropping) kept.push(line);
        open = null;
        dropping = false;
      } else if (!dropping) {
        kept.push(line);
      }
      continue;
    }

    const fence = parseOpeningFence(line);
    if (fence !== null) {
      open = fence;
      dropping = isSuggestionsLanguage(fence.language);
      if (!dropping) kept.push(line);
      continue;
    }

    kept.push(line);
  }

  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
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
