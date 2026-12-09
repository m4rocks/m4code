import { create } from "zustand";

/**
 * What the timeline hands a session's composer: the text of an edit-and-rewind, or a citation of a message. The
 * timeline's actions put them here; the composer takes them, in order, once it has focus. Living outside the
 * component tree keeps the timeline from owning composer state.
 */

const MAX_QUOTE_CHARS = 2000;

/** A message's text, trimmed and clipped so a citation of a long answer does not flood the box. */
export function clipQuote(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_QUOTE_CHARS ? `${trimmed.slice(0, MAX_QUOTE_CHARS).trimEnd()}…` : trimmed;
}

/** A quoted copy of a message, every line marked so the agent reads it as a reference rather than a request. */
export function quoteBlock(text: string): string {
  const clipped = clipQuote(text);
  if (clipped.length === 0) return "";
  return clipped
    .split("\n")
    .map((line) => (line.trim().length === 0 ? ">" : `> ${line}`))
    .join("\n");
}

export type ComposerInsert =
  | { kind: "text"; text: string }
  /** A cited message: its text and where it came from, drawn as a citation block. */
  | { kind: "citation"; text: string; source: string };

interface ComposerDraftState {
  /** What waits for a composer, per session, in the order it was asked for. */
  pending: Record<string, ComposerInsert[]>;
  insert: (threadId: string, item: ComposerInsert) => void;
  take: (threadId: string) => ComposerInsert[];
}

export const useComposerDraft = create<ComposerDraftState>()((set, get) => ({
  pending: {},
  insert: (threadId, item) => {
    if (item.text.trim().length === 0) return;
    set((state) => ({
      pending: { ...state.pending, [threadId]: [...(state.pending[threadId] ?? []), item] },
    }));
  },
  take: (threadId) => {
    const items = get().pending[threadId] ?? [];
    if (items.length === 0) return [];
    set((state) => {
      const pending = { ...state.pending };
      delete pending[threadId];
      return { pending };
    });
    return items;
  },
}));
