import type { Layout } from "react-resizable-panels";
import { create } from "zustand";

/**
 * Where the panels sit, remembered per device. Sizes come from `react-resizable-panels` as a percentage map per
 * group; visibility is plain flags. Every read and write of `localStorage` is guarded: a
 * browser in private mode throws instead of returning null.
 */

/**
 * What the window shows instead of the conversation: the editor beside the chat, and the side chat next. The mode
 * decides for itself whether the left sidebar goes with it (`hidesLeft`). The GitHub pane is not one of these: it
 * takes the conversation and the inspector's room through the shell's view.
 */
export type ExpandedMode = "editor";

/** Only the editor gives up the left sidebar: it needs the width, and the session list is a click away. */
export function hidesLeft(mode: ExpandedMode | null): boolean {
  return mode === "editor";
}

export interface ShellLayoutState {
  leftOpen: boolean;
  rightOpen: boolean;
  expanded: ExpandedMode | null;
  terminalOpen: boolean;
  /** The session list's width in pixels, as the panes last laid it out: the top bar's divider sits on it. */
  leftWidth: number;

  toggleLeft: () => void;
  toggleRight: () => void;
  toggleExpanded: (mode: ExpandedMode) => void;
  closeExpanded: () => void;
  toggleTerminal: () => void;
  setLeftOpen: (open: boolean) => void;
  setRightOpen: (open: boolean) => void;
  setLeftWidth: (width: number) => void;
}

interface StoredLayout {
  leftOpen: boolean;
  rightOpen: boolean;
  expanded: ExpandedMode | null;
  terminalOpen: boolean;
}

const SHELL_KEY = "m4code.shell.layout";
const SIZES_KEY = "m4code.shell.sizes";

export const DEFAULT_LAYOUT: StoredLayout = {
  leftOpen: true,
  rightOpen: true,
  expanded: null,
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
    expanded: stored.expanded === "editor" ? stored.expanded : null,
    terminalOpen: Boolean(stored.terminalOpen),
  };
}

function saveLayout(state: ShellLayoutState): void {
  const stored: StoredLayout = {
    leftOpen: state.leftOpen,
    rightOpen: state.rightOpen,
    expanded: state.expanded,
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
    // The editor takes both sidebars' room, so asking for either one is asking to leave the editor: it closes and the
    // sidebar shows, rather than the toggle flipping a sidebar nobody can see.
    toggleLeft: () =>
      patch(get().expanded === "editor" ? { expanded: null, leftOpen: true } : { leftOpen: !get().leftOpen }),
    toggleRight: () =>
      patch(get().expanded === "editor" ? { expanded: null, rightOpen: true } : { rightOpen: !get().rightOpen }),
    toggleExpanded: (mode) => patch({ expanded: get().expanded === mode ? null : mode }),
    closeExpanded: () => patch({ expanded: null }),
    toggleTerminal: () => patch({ terminalOpen: !get().terminalOpen }),
    setLeftOpen: (open) => patch({ leftOpen: open }),
    setRightOpen: (open) => patch({ rightOpen: open }),
    leftWidth: 272,
    setLeftWidth: (width) => {
      if (Math.abs(get().leftWidth - width) < 0.5) return;
      set({ leftWidth: width });
    },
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

/** The part of a panel's imperative handle the layout drives; `PanelImperativeHandle` satisfies it. */
export interface CollapsiblePane {
  collapse: () => void;
  expand: () => void;
}

/**
 * Collapse a hidden pane and expand a shown one. Both calls do nothing when the pane is already in that state, so
 * this is safe to run on every render.
 */
export function syncPanel(panel: CollapsiblePane | null, shown: boolean): void {
  if (panel === null) return;
  if (shown) panel.expand();
  else panel.collapse();
}

/**
 * The sizes worth remembering: a collapsed pane reports 0, and storing that would restore it closed on the next
 * start even though the layout says it is open.
 */
export function withoutCollapsed(layout: Layout): Layout {
  const kept: Layout = {};
  for (const [id, size] of Object.entries(layout)) {
    if (size > 0) kept[id] = size;
  }
  return kept;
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
