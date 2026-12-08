import { create } from "zustand";

/**
 * Text headed for the composer of one session. The timeline's quote and edit-and-rewind actions put the text
 * here; the composer drains it with `take`, usually on focus. Living outside the component tree keeps the
 * timeline from owning composer state.
 */

const MAX_QUOTE_CHARS = 2000;

/** A quoted copy of a message, every line marked so the agent reads it as a reference rather than a request. */
export function quoteBlock(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  const clipped =
    trimmed.length > MAX_QUOTE_CHARS ? `${trimmed.slice(0, MAX_QUOTE_CHARS).trimEnd()}…` : trimmed;
  const quoted = clipped
    .split("\n")
    .map((line) => (line.trim().length === 0 ? ">" : `> ${line}`))
    .join("\n");
  return `${quoted}\n\n`;
}

interface ComposerDraftState {
  /** Text waiting for a composer, per session, kept as one string so quotes append. */
  pending: Record<string, string>;
  insert: (threadId: string, text: string) => void;
  take: (threadId: string) => string | null;
}

export const useComposerDraft = create<ComposerDraftState>()((set, get) => ({
  pending: {},
  insert: (threadId, text) => {
    if (text.length === 0) return;
    set((state) => ({
      pending: { ...state.pending, [threadId]: (state.pending[threadId] ?? "") + text },
    }));
  },
  take: (threadId) => {
    const text = get().pending[threadId] ?? null;
    if (text === null) return null;
    set((state) => {
      const pending = { ...state.pending };
      delete pending[threadId];
      return { pending };
    });
    return text;
  },
}));
