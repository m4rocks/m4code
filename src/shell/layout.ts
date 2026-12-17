import type { Layout } from "react-resizable-panels";
import { create } from "zustand";

/**
 * Where the panels sit, remembered per device. Sizes come from `react-resizable-panels` as a percentage map per
 * group; visibility is plain flags. The terminal is not here: each session opens and closes its own (`tabs.logic`). Every read and write of `localStorage` is guarded: a
 * browser in private mode throws instead of returning null.
 */

/**
 * What opens in the universal splitscreen pane beside the conversation: the editor, GitHub, a subagent, and
 * future panes such as side chats. Each kind declares its own minimum width, default split share, whether it
 * yields the left sidebar, and whether it persists across reloads (`SPLIT_PANE_CONFIG`).
 */
export type SplitPane =
  | { kind: "architecture" }
  | { kind: "editor" }
  | { kind: "github"; cwd: string | null; repo?: string | null; item?: { pull: boolean; number: number } | null }
  | { kind: "subagent"; threadId: string; toolCallId?: string | null };

export type SplitPaneKind = SplitPane["kind"];

export interface SplitPaneConfig {
  /** Narrowest width (px) the pane is worth docking beside the conversation; below this it opens as an overlay. */
  minWidth: number;
  /** Initial share (%) of the chat + split row; chat takes the larger share (`100 - defaultPercent`). */
  defaultPercent: number;
  /** Whether opening this pane collapses the left session list for extra horizontal room. */
  hidesLeft: boolean;
  /** Whether reopening the app restores this pane. Ephemeral targets (GitHub, subagent) start closed. */
  persisted: boolean;
}

export const SPLIT_PANE_CONFIG: Record<SplitPaneKind, SplitPaneConfig> = {
  architecture: { minWidth: 420, defaultPercent: 46, hidesLeft: true, persisted: false },
  editor: { minWidth: 460, defaultPercent: 44, hidesLeft: true, persisted: true },
  github: { minWidth: 420, defaultPercent: 42, hidesLeft: false, persisted: false },
  subagent: { minWidth: 380, defaultPercent: 40, hidesLeft: false, persisted: false },
};

/** Whether the active split pane borrows the left sidebar's width. */
export function hidesLeft(pane: SplitPane | null): boolean {
  return pane !== null && SPLIT_PANE_CONFIG[pane.kind].hidesLeft;
}

/** Minimum pixel width needed to dock `pane` beside the conversation. */
export function splitMinWidth(pane: SplitPane | null): number {
  return pane === null ? 0 : SPLIT_PANE_CONFIG[pane.kind].minWidth;
}

/** Whether two split pane descriptors point at the same view, used by `toggleSplit` to decide close vs switch. */
export function sameSplitPane(a: SplitPane | null, b: SplitPane): boolean {
  if (a === null || a.kind !== b.kind) return false;
  switch (a.kind) {
    case "architecture":
    case "editor":
      return true;
    case "github":
      return (
        b.kind === "github" &&
        a.cwd === b.cwd &&
        (a.item?.number ?? null) === (b.item?.number ?? null) &&
        (a.item?.pull ?? null) === (b.item?.pull ?? null)
      );
    case "subagent":
      return (
        b.kind === "subagent" &&
        a.threadId === b.threadId &&
        (a.toolCallId ?? null) === (b.toolCallId ?? null)
      );
  }
}

export interface ShellLayoutState {
  leftOpen: boolean;
  rightOpen: boolean;
  split: SplitPane | null;

  toggleLeft: () => void;
  toggleRight: () => void;
  openSplit: (pane: SplitPane) => void;
  toggleSplit: (pane: SplitPane) => void;
  closeSplit: () => void;
  setLeftOpen: (open: boolean) => void;
  setRightOpen: (open: boolean) => void;
}

interface StoredLayout {
  leftOpen: boolean;
  rightOpen: boolean;
  split: SplitPane | null;
  /** Legacy key written before `split` replaced `expanded`. */
  expanded?: string | null;
}

const SHELL_KEY = "m4code.shell.layout";
const SIZES_KEY = "m4code.shell.sizes";
const WIDTHS_KEY = "m4code.shell.widths";

/** The side columns, whose widths are kept in pixels so a bigger or smaller window does not stretch them. */
export type SideColumn = "left" | "cards";

/** Each column's width until it is dragged, and its limits. */
export const COLUMN_WIDTHS: Record<SideColumn, { initial: number; min: number; max: number }> = {
  left: { initial: 268, min: 220, max: 420 },
  cards: { initial: 280, min: 240, max: 440 },
};

/** The narrowest the conversation may get before a pane beside it opens over it instead. */
export const CHAT_MIN_WIDTH = 440;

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
  split: null,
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

function restoreSplit(stored: StoredLayout): SplitPane | null {
  if (stored.split?.kind === "editor") return { kind: "editor" };
  if (stored.expanded === "editor") return { kind: "editor" };
  return null;
}

function persisted(): StoredLayout {
  const stored = readJson<StoredLayout>(SHELL_KEY, DEFAULT_LAYOUT);
  return {
    leftOpen: Boolean(stored.leftOpen),
    rightOpen: Boolean(stored.rightOpen),
    split: restoreSplit(stored),
  };
}

function saveLayout(state: ShellLayoutState): void {
  const stored: StoredLayout = {
    leftOpen: state.leftOpen,
    rightOpen: state.rightOpen,
    split: state.split !== null && SPLIT_PANE_CONFIG[state.split.kind].persisted ? state.split : null,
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
    // A split pane that borrows the left sidebar yields it when the user asks for sessions; other split panes leave
    // the left sidebar toggleable in place.
    toggleLeft: () =>
      patch(hidesLeft(get().split) ? { split: null, leftOpen: true } : { leftOpen: !get().leftOpen }),
    // Every split pane takes the right column's room, so asking for the context cards closes the split pane and shows
    // the cards.
    toggleRight: () =>
      patch(get().split !== null ? { split: null, rightOpen: true } : { rightOpen: !get().rightOpen }),
    openSplit: (pane) => patch({ split: pane }),
    toggleSplit: (pane) => patch({ split: sameSplitPane(get().split, pane) ? null : pane }),
    closeSplit: () => patch({ split: null }),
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
