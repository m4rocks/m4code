import { useSyncExternalStore } from "react";
import type { Layout } from "react-resizable-panels";
import { create } from "zustand";

import { readStoredJson, writeStored } from "@/lib/storage";

/**
 * Where the panels sit, remembered per device. Sizes come from `react-resizable-panels` as a percentage map per
 * group; visibility is plain flags. The terminal is not here: each session opens and closes its own
 * (`tabs.logic`).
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
  editor: { minWidth: 460, defaultPercent: 54, hidesLeft: true, persisted: true },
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
 * Stored widths and sizes, parsed once and then kept current by the saves below. Renders read these instead of
 * re-parsing storage on every frame; `onLayoutChanged` fires on release, not per frame, so each save updates its
 * cache and writes straight to storage.
 */
let widthsCache: Partial<Record<SideColumn, unknown>> | null = null;
let sizesCache: Sizes | null = null;
let storageHooked = false;

/** Follows dragged column widths, so a layout that depends on them can update while the drag is still going. */
const widthListeners = new Set<() => void>();
let widthsVersion = 0;

function notifyWidths(): void {
  widthsVersion += 1;
  for (const listener of widthListeners) listener();
}

function subscribeWidths(listener: () => void): () => void {
  widthListeners.add(listener);
  return () => {
    widthListeners.delete(listener);
  };
}

const widthsVersionSnapshot = () => widthsVersion;

/** A revision that changes whenever a column width changes. */
export function useColumnWidths(): number {
  return useSyncExternalStore(subscribeWidths, widthsVersionSnapshot);
}

function hookStorageInvalidation(): void {
  if (storageHooked || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  storageHooked = true;
  // Another tab or window changed or cleared what was saved: read it again next time.
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== WIDTHS_KEY && event.key !== SIZES_KEY) return;
    if (event.key === null || event.key === WIDTHS_KEY) {
      widthsCache = null;
      notifyWidths();
    }
    if (event.key === null || event.key === SIZES_KEY) sizesCache = null;
  });
}

/** A column's remembered width, held to its limits. */
export function loadWidth(column: SideColumn): number {
  const { initial, min, max } = COLUMN_WIDTHS[column];
  const stored = readWidths()[column];
  return typeof stored === "number" && Number.isFinite(stored) ? Math.min(max, Math.max(min, Math.round(stored))) : initial;
}

function readWidths(): Partial<Record<SideColumn, unknown>> {
  hookStorageInvalidation();
  if (widthsCache === null) {
    const stored = readStoredJson(WIDTHS_KEY);
    widthsCache =
      stored !== null && typeof stored === "object" && !Array.isArray(stored)
        ? (stored as Partial<Record<SideColumn, unknown>>)
        : {};
  }
  return widthsCache;
}

export function saveWidth(column: SideColumn, width: number): void {
  if (!(width > 0)) return;
  const rounded = Math.round(width);
  const widths = readWidths();
  if (widths[column] === rounded) return;
  widths[column] = rounded;
  notifyWidths();
  writeStored(WIDTHS_KEY, JSON.stringify(widths));
}

export const DEFAULT_LAYOUT: StoredLayout = {
  leftOpen: true,
  rightOpen: true,
  split: null,
};

function persisted(): Pick<ShellLayoutState, "leftOpen" | "rightOpen" | "split"> {
  const stored: StoredLayout = { ...DEFAULT_LAYOUT, ...(readStoredJson(SHELL_KEY) as Partial<StoredLayout> | null) };
  return {
    leftOpen: Boolean(stored.leftOpen),
    rightOpen: Boolean(stored.rightOpen),
    split: stored.split?.kind === "editor" || stored.expanded === "editor" ? { kind: "editor" } : null,
  };
}

function saveLayout(state: ShellLayoutState): void {
  const stored: StoredLayout = {
    leftOpen: state.leftOpen,
    rightOpen: state.rightOpen,
    split: state.split !== null && SPLIT_PANE_CONFIG[state.split.kind].persisted ? state.split : null,
  };
  writeStored(SHELL_KEY, JSON.stringify(stored));
}

export const useShellLayout = create<ShellLayoutState>()((set, get) => {
  const patch = (next: Partial<ShellLayoutState>) => {
    set(next);
    saveLayout({ ...get(), ...next });
  };
  return {
    ...persisted(),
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
  };
});

type Sizes = Record<string, Layout>;

function readSizes(): Sizes {
  hookStorageInvalidation();
  if (sizesCache === null) {
    const stored = readStoredJson(SIZES_KEY);
    sizesCache =
      stored !== null && typeof stored === "object" && !Array.isArray(stored) ? (stored as Sizes) : {};
  }
  return sizesCache;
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
  const sizes = readSizes();
  sizes[group] = layout;
  writeStored(SIZES_KEY, JSON.stringify(sizes));
}
