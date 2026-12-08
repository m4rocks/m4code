import { create } from "zustand";

import { useShellLayout } from "@/shell/layout";

import { tabKey } from "./editor.logic";

/**
 * What the editor pane shows: open files, diffs and checkpoint diffs as tabs. Anything may open a tab; the pane
 * renders them. Unsaved file text lives here too, so a tab keeps its edits while another tab is in front and the
 * tab bar can draw the dirty dot.
 */

export type EditorTab =
  | { kind: "file"; path: string }
  | { kind: "diff"; cwd: string; path?: string; staged?: boolean }
  | { kind: "checkpoint"; threadId: string; ordinal: number };

interface EditorState {
  tabs: EditorTab[];
  active: number;
  /** Unsaved text per file path. A key here is exactly what the dirty dot means. */
  drafts: Record<string, string>;
  /** The Mod+P finder: in the store because its command has to work while the pane is closed. */
  quickOpen: boolean;
  open: (tab: EditorTab) => void;
  activate: (index: number) => void;
  close: (index: number) => void;
  closeTab: (tab: EditorTab) => void;
  /** Records unsaved text, or forgets it (null) once the text is back on disk. */
  setDraft: (path: string, text: string | null) => void;
  setQuickOpen: (open: boolean) => void;
}

export const useEditor = create<EditorState>()((set) => ({
  tabs: [],
  active: 0,
  drafts: {},
  quickOpen: false,

  open: (tab) => {
    if (!useShellLayout.getState().editorOpen) useShellLayout.getState().toggleEditor();
    set((state) => {
      const key = tabKey(tab);
      const at = state.tabs.findIndex((candidate) => tabKey(candidate) === key);
      if (at >= 0) return { active: at };
      return { tabs: [...state.tabs, tab], active: state.tabs.length };
    });
  },

  activate: (index) =>
    set((state) => (index < 0 || index >= state.tabs.length ? {} : { active: index })),

  close: (index) =>
    set((state) => {
      const closing = state.tabs[index];
      if (!closing) return {};
      const tabs = state.tabs.filter((_, at) => at !== index);
      const drafts = { ...state.drafts };
      if (closing.kind === "file") delete drafts[closing.path];
      return { tabs, drafts, active: Math.min(state.active, Math.max(0, tabs.length - 1)) };
    }),

  closeTab: (tab) =>
    set((state) => {
      const at = state.tabs.findIndex((candidate) => tabKey(candidate) === tabKey(tab));
      if (at < 0) return {};
      const tabs = state.tabs.filter((_, index) => index !== at);
      const drafts = { ...state.drafts };
      if (tab.kind === "file") delete drafts[tab.path];
      return { tabs, drafts, active: Math.min(state.active, Math.max(0, tabs.length - 1)) };
    }),

  setDraft: (path, text) =>
    set((state) => {
      const drafts = { ...state.drafts };
      if (text === null) delete drafts[path];
      else drafts[path] = text;
      return { drafts };
    }),

  setQuickOpen: (open) => set({ quickOpen: open }),
}));
