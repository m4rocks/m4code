import { create } from "zustand";

/** What the editor pane shows: open files and diffs as tabs. Anything may open a tab; the pane renders them. */
export type EditorTab =
  | { kind: "file"; path: string }
  | { kind: "diff"; cwd: string; path?: string; staged?: boolean }
  | { kind: "checkpoint"; threadId: string; ordinal: number };

interface EditorState {
  tabs: EditorTab[];
  active: number;
  open: (tab: EditorTab) => void;
  close: (index: number) => void;
}

export const useEditor = create<EditorState>()((set) => ({
  tabs: [],
  active: 0,
  open: (tab) =>
    set((state) => {
      const at = state.tabs.findIndex((t) => JSON.stringify(t) === JSON.stringify(tab));
      if (at >= 0) return { active: at };
      return { tabs: [...state.tabs, tab], active: state.tabs.length };
    }),
  close: (index) =>
    set((state) => {
      const tabs = state.tabs.filter((_, i) => i !== index);
      return { tabs, active: Math.min(state.active, Math.max(0, tabs.length - 1)) };
    }),
}));
