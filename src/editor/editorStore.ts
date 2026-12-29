import { create } from "zustand";

import { without } from "@/lib/utils";
import { activeSessionHostId } from "@/runtime/api";
import { useShellLayout } from "@/shell/layout";

import { normalizePath, tabKey } from "./editor.logic";

/**
 * What the editor pane shows: open files, diffs and checkpoint diffs as tabs. Anything may open a tab; the pane
 * renders them. Unsaved file text lives here too, so a tab keeps its edits while another tab is in front and the
 * tab bar can draw the dirty dot.
 */

export type EditorTab =
  | { kind: "file"; path: string; hostId?: string | null; line?: number }
  | { kind: "diff"; cwd: string; hostId: string | null; threadId: string | null; path?: string; staged?: boolean }
  | { kind: "checkpoint"; threadId: string; ordinal: number };

interface EditorState {
  tabs: EditorTab[];
  active: number;
  /** Unsaved text per file tab. A key here is exactly what the dirty dot means. */
  drafts: Record<string, string>;
  /** What the file held when each draft was started: a save over anything newer would undo it unseen. */
  bases: Record<string, string>;
  /** The index of a tab whose unsaved text would be lost by closing it, while the reader decides. */
  closing: number | null;
  /** The Mod+P finder: in the store because its command has to work while the pane is closed. */
  quickOpen: boolean;
  /** The file tree beside the tabs is shown. */
  tree: boolean;
  toggleTree: () => void;
  open: (tab: EditorTab) => void;
  activate: (index: number) => void;
  close: (index: number) => void;
  closeTab: (tab: EditorTab) => void;
  /** Closes a tab, or parks it for the discard confirmation when it holds unsaved text. */
  requestClose: (index: number) => void;
  confirmClose: () => void;
  cancelClose: () => void;
  /** Records unsaved text, or forgets it (null) once the text is back on disk. `base` is the text it started from. */
  setDraft: (key: string, text: string | null, base?: string) => void;
  /** Keeps a draft over the newer text on disk, as the reader chose. */
  rebase: (key: string, base: string) => void;
  saved: (key: string, text: string) => void;
  moveFiles: (hostId: string | null, from: string, to: string) => void;
  setQuickOpen: (open: boolean) => void;
}

/** The store without the unsaved text of one tab. */
function withoutDraft(state: EditorState, key: string): Pick<EditorState, "drafts" | "bases"> {
  return { drafts: without(state.drafts, key), bases: without(state.bases, key) };
}

/** The store after one tab closes: its draft goes with it, and a neighbour takes the front. */
function afterClose(state: EditorState, index: number): Partial<EditorState> {
  const closing = state.tabs[index];
  if (!closing) return {};
  const tabs = state.tabs.filter((_, at) => at !== index);
  return {
    tabs,
    ...(closing.kind === "file" ? withoutDraft(state, tabKey(closing)) : {}),
    active: Math.min(state.active > index ? state.active - 1 : state.active, Math.max(0, tabs.length - 1)),
    closing: null,
  };
}

/** Whether closing this tab would throw away text the reader typed. */
function hasDraft(state: EditorState, index: number): boolean {
  const tab = state.tabs[index];
  return tab !== undefined && tab.kind === "file" && state.drafts[tabKey(tab)] !== undefined;
}

/** Opens the editor beside the conversation, unless it is there. */
export function showEditor(): void {
  const layout = useShellLayout.getState();
  if (layout.split?.kind !== "editor") layout.openSplit({ kind: "editor" });
}

export const useEditor = create<EditorState>()((set) => ({
  tabs: [],
  active: 0,
  drafts: {},
  bases: {},
  closing: null,
  quickOpen: false,
  tree: true,

  toggleTree: () => set((state) => ({ tree: !state.tree })),

  open: (input) => {
    const tab = input.kind === "file" ? { ...input, hostId: input.hostId ?? activeSessionHostId() } : input;
    showEditor();
    set((state) => {
      const key = tabKey(tab);
      const at = state.tabs.findIndex((candidate) => tabKey(candidate) === key);
      if (at >= 0) {
        // Reopening a review asks for the current patch, even when its tab was already selected. A file reopened
        // at a line moves the reader to it; otherwise the tab stays exactly as it was.
        return tab.kind === "file" && tab.line === undefined
          ? { active: at }
          : { active: at, tabs: state.tabs.map((item, index) => index === at ? tab : item) };
      }
      return { tabs: [...state.tabs, tab], active: state.tabs.length };
    });
  },

  activate: (index) =>
    set((state) => (index < 0 || index >= state.tabs.length ? {} : { active: index })),

  close: (index) => set((state) => afterClose(state, index)),

  closeTab: (tab) =>
    set((state) => {
      const at = state.tabs.findIndex((candidate) => tabKey(candidate) === tabKey(tab));
      return at < 0 ? {} : afterClose(state, at);
    }),

  requestClose: (index) =>
    set((state) => (hasDraft(state, index) ? { closing: index } : afterClose(state, index))),

  confirmClose: () => set((state) => (state.closing === null ? {} : afterClose(state, state.closing))),

  cancelClose: () => set({ closing: null }),

  setDraft: (key, text, base) =>
    set((state) => {
      if (text === null) return withoutDraft(state, key);
      return {
        drafts: { ...state.drafts, [key]: text },
        ...(base !== undefined && state.bases[key] === undefined ? { bases: { ...state.bases, [key]: base } } : {}),
      };
    }),

  rebase: (key, base) => set((state) => ({ bases: { ...state.bases, [key]: base } })),

  saved: (key, text) =>
    set((state) => {
      if (state.drafts[key] === undefined) return state;
      // Typed on while it saved: what is left unsaved started from the text that just landed.
      if (state.drafts[key] !== text) return { bases: { ...state.bases, [key]: text } };
      return withoutDraft(state, key);
    }),

  moveFiles: (hostId, from, to) =>
    set((state) => {
      const base = normalizePath(from);
      const drafts = { ...state.drafts };
      const bases = { ...state.bases };
      const tabs = state.tabs.map((tab) => {
        if (tab.kind !== "file" || tab.hostId !== hostId) return tab;
        const path = normalizePath(tab.path);
        if (path !== base && !path.startsWith(base + "/")) return tab;
        const moved = { ...tab, path: to + path.slice(base.length) };
        const draft = drafts[tabKey(tab)];
        if (draft !== undefined) {
          delete drafts[tabKey(tab)];
          drafts[tabKey(moved)] = draft;
          const from = bases[tabKey(tab)];
          delete bases[tabKey(tab)];
          if (from !== undefined) bases[tabKey(moved)] = from;
        }
        return moved;
      });
      return { tabs, drafts, bases };
    }),

  setQuickOpen: (open) => set({ quickOpen: open }),
}));
