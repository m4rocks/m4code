import type { Layout } from "react-resizable-panels";
import { create } from "zustand";

/**
 * Where the panels sit, remembered per device. Sizes come from `react-resizable-panels` as a percentage map per
 * group; visibility and the open thread are plain flags. Every read and write of `localStorage` is guarded: a
 * browser in private mode throws instead of returning null.
 */

export interface ShellLayoutState {
  leftOpen: boolean;
  rightOpen: boolean;
  editorOpen: boolean;
  terminalOpen: boolean;
  activeThreadId: string | null;

  toggleLeft: () => void;
  toggleRight: () => void;
  toggleEditor: () => void;
  toggleTerminal: () => void;
  setLeftOpen: (open: boolean) => void;
  setRightOpen: (open: boolean) => void;
  setActiveThread: (id: string | null) => void;
}

interface StoredLayout {
  leftOpen: boolean;
  rightOpen: boolean;
  editorOpen: boolean;
  terminalOpen: boolean;
}

const SHELL_KEY = "m4code.shell.layout";
const SIZES_KEY = "m4code.shell.sizes";

export const DEFAULT_LAYOUT: StoredLayout = {
  leftOpen: true,
  rightOpen: true,
  editorOpen: false,
  terminalOpen: false,
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...(JSON.parse(raw) as T) };
  } catch {
    return fallback;
  }
}

function persisted(): StoredLayout {
  const stored = readJson<StoredLayout>(SHELL_KEY, DEFAULT_LAYOUT);
  return {
    leftOpen: Boolean(stored.leftOpen),
    rightOpen: Boolean(stored.rightOpen),
    editorOpen: Boolean(stored.editorOpen),
    terminalOpen: Boolean(stored.terminalOpen),
  };
}

function saveLayout(state: ShellLayoutState): void {
  const stored: StoredLayout = {
    leftOpen: state.leftOpen,
    rightOpen: state.rightOpen,
    editorOpen: state.editorOpen,
    terminalOpen: state.terminalOpen,
  };
  try {
    localStorage.setItem(SHELL_KEY, JSON.stringify(stored));
  } catch {
    // A device that refuses storage simply forgets the layout.
  }
}

export const useShellLayout = create<ShellLayoutState>()((set, get) => {
  const initial = persisted();
  const patch = (next: Partial<ShellLayoutState>) => {
    set(next);
    saveLayout({ ...get(), ...next });
  };
  return {
    ...initial,
    activeThreadId: null,
    toggleLeft: () => patch({ leftOpen: !get().leftOpen }),
    toggleRight: () => patch({ rightOpen: !get().rightOpen }),
    toggleEditor: () => patch({ editorOpen: !get().editorOpen }),
    toggleTerminal: () => patch({ terminalOpen: !get().terminalOpen }),
    setLeftOpen: (open) => patch({ leftOpen: open }),
    setRightOpen: (open) => patch({ rightOpen: open }),
    setActiveThread: (id) => set({ activeThreadId: id }),
  };
});

type Sizes = Record<string, Layout>;

function readSizes(): Sizes {
  try {
    const raw = localStorage.getItem(SIZES_KEY);
    return raw ? (JSON.parse(raw) as Sizes) : {};
  } catch {
    return {};
  }
}

/** The remembered sizes of one pane group, if this device has any. */
export function loadSizes(group: string): Layout | undefined {
  return readSizes()[group];
}

export function saveSizes(group: string, layout: Layout): void {
  const all = readSizes();
  all[group] = layout;
  try {
    localStorage.setItem(SIZES_KEY, JSON.stringify(all));
  } catch {
    // See above: no storage, no memory.
  }
}
