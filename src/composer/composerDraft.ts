import { create } from "zustand";

import type { Attachment } from "@/protocol/Attachment";
import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";

/** A cross-harness switch picked in the composer, held until the user sends a message. */
export interface StagedHandoff {
  harness: Harness;
  model: string;
  effort: Effort | null;
}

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

/** The draft-store key of the box that starts a new session, which has no session id yet. */
export const NEW_SESSION_DRAFT = "new-session";

export type ComposerInsert =
  | { kind: "text"; text: string }
  /** A cited message, or part of one, drawn as a citation block. */
  | { kind: "citation"; text: string }
  /** Files already on the host, as attachment chips; `preview` is an image's object URL, or empty. */
  | { kind: "files"; files: { attachment: Attachment; preview: string }[] }
  /** A file or folder of the session's project, as a reference chip. */
  | { kind: "file"; path: string; line?: number };

function isEmpty(item: ComposerInsert): boolean {
  if (item.kind === "files") return item.files.length === 0;
  if (item.kind === "file") return item.path.length === 0;
  return item.text.trim().length === 0;
}

interface ComposerDraftState {
  /** What waits for a composer, per session, in the order it was asked for. */
  pending: Record<string, ComposerInsert[]>;
  /** A harness switch picked in a session's model picker, applied when the next message is sent. */
  handoff: Record<string, StagedHandoff>;
  insert: (threadId: string, item: ComposerInsert) => void;
  take: (threadId: string) => ComposerInsert[];
  setHandoff: (threadId: string, target: StagedHandoff | null) => void;
}

export const useComposerDraft = create<ComposerDraftState>()((set, get) => ({
  pending: {},
  handoff: {},
  insert: (threadId, item) => {
    if (isEmpty(item)) return;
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
  setHandoff: (threadId, target) => {
    set((state) => {
      const handoff = { ...state.handoff };
      if (target === null) delete handoff[threadId];
      else handoff[threadId] = target;
      return { handoff };
    });
  },
}));
