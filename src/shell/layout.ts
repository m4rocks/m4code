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

  toggleLeft: () => void;
  toggleRight: () => void;
  toggleExpanded: (mode: ExpandedMode) => void;
  closeExpanded: () => void;
  toggleTerminal: () => void;
  setLeftOpen: (open: boolean) => void;
  setRightOpen: (open: boolean) => void;
}

interface StoredLayout {
  leftOpen: boolean;
  rightOpen: boolean;
  expanded: ExpandedMode | null;
  terminalOpen: boolean;
}

const SHELL_KEY = "m4code.shell.layout";
const SIZES_KEY = "m4code.shell.sizes";
const WIDTHS_KEY = "m4code.shell.widths";

/** The side columns, whose widths are kept in pixels so a bigger or smaller window does not stretch them. */
export type SideColumn = "left" | "cards" | "github";

/** Each column's width until it is dragged, and its limits. The cards and the GitHub pane share the right column. */
export const COLUMN_WIDTHS: Record<SideColumn, { initial: number; min: number; max: number }> = {
  left: { initial: 240, min: 200, max: 420 },
  cards: { initial: 256, min: 220, max: 440 },
  github: { initial: 520, min: 380, max: 760 },
};

/** The narrowest the conversation may get before a pane beside it opens over it instead. */
export const CHAT_MIN_WIDTH = 440;

/** The narrowest the editor is worth opening beside the conversation. */
export const EDITOR_MIN_WIDTH = 520;

/**
 * Whether a pane `side` pixels wide fits beside the conversation in a window `window` wide, with the session list
 * taking `left` (0 when hidden). When it does not, the pane opens over the conversation instead.
 */
export function fitsBeside(window: number, left: number, side: number): boolean {
  return window - left - side >= CHAT_MIN_WIDTH;
}

/** A column's remembered width, held to its limits. */
export function loadWidth(column: SideColumn): number {
  const { initial, min, max } = COLUMN_WIDTHS[column];
  try {
    const stored = (JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? "{}") as Partial<Record<SideColumn, unknown>>)[column];
    return typeof stored === "number" && Number.isFinite(stored) ? Math.min(max, Math.max(min, Math.round(stored))) : initial;
  } catch {
    return initial;
  }
}

export function saveWidth(column: SideColumn, width: number): void {
  if (!(width > 0)) return;
  try {
    const all = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? "{}") as Record<string, number>;
    all[column] = Math.round(width);
    localStorage.setItem(WIDTHS_KEY, JSON.stringify(all));
  } catch {
    // No storage, no memory.
  }
}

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
