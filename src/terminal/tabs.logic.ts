import { create } from "zustand";

/**
 * The terminal pane's tabs. Every tab is a shell process on the host; this is the list the strip draws, plus the
 * host id the pane uses to route output. It lives outside React so a tab keeps its identity while the pane
 * re-renders, and so `close` can settle which tab becomes active without the component tracking indices.
 */

export interface TerminalTab {
  /** Stable key for the strip and the tab's xterm instance; it outlives the host id arriving. */
  key: string;
  /** The host's terminal id, null until `terminal.open` answers. */
  hostId: string | null;
  title: string;
  /** The folder the shell started in. */
  cwd: string;
  /** The shell's exit code once it ended, null while it runs. */
  exitCode: number | null;
  /** The shell is gone: it exited (with or without a code, a signal gives none) or its connection dropped. */
  ended: boolean;
}

export interface TerminalTabsState {
  tabs: TerminalTab[];
  activeKey: string | null;
  /** Opens a tab and makes it active; returns its key. */
  add: (cwd: string) => string;
  close: (key: string) => void;
  activate: (key: string) => void;
  /** Records the host id `terminal.open` answered with. */
  attach: (key: string, hostId: string) => void;
  /** Marks the tab whose shell ended, so the strip can show it. */
  exit: (hostId: string, code: number | null) => void;
  reset: () => void;
}

/** The lowest `Terminal n` no tab is using, so closing one and opening another keeps the strip readable. */
export function nextTitle(titles: string[]): string {
  for (let n = 1; ; n += 1) {
    const candidate = `Terminal ${n}`;
    if (!titles.includes(candidate)) return candidate;
  }
}

/**
 * The folder a new shell starts in: the selected session's working tree, then the first project, then the
 * host's home. Null only before `host.hello` has answered.
 */
export function preferredCwd(sources: {
  threadCwd: string | null;
  projects: { path: string }[];
  home: string | null;
}): string | null {
  if (sources.threadCwd) return sources.threadCwd;
  const project = sources.projects.find((candidate) => candidate.path.length > 0);
  if (project) return project.path;
  return sources.home && sources.home.length > 0 ? sources.home : null;
}

/** Which tab the strip selects after the one at `closedIndex` went away: its right neighbour, else its left. */
export function nextActiveKey(remaining: TerminalTab[], closedIndex: number): string | null {
  if (remaining.length === 0) return null;
  const index = Math.min(Math.max(closedIndex, 0), remaining.length - 1);
  return remaining[index]?.key ?? null;
}

/** The tab a host terminal id belongs to, for routing output events. */
export function tabForHost(tabs: TerminalTab[], hostId: string): TerminalTab | undefined {
  return tabs.find((tab) => tab.hostId === hostId);
}

export function createTerminalTabs() {
  // Per-store, so two stores in one test process never hand out the same key.
  let counter = 0;
  return create<TerminalTabsState>()((set, get) => ({
    tabs: [],
    activeKey: null,

    add: (cwd) => {
      counter += 1;
      const key = `terminal-${counter}`;
      const tab: TerminalTab = {
        key,
        hostId: null,
        title: nextTitle(get().tabs.map((existing) => existing.title)),
        cwd,
        exitCode: null,
        ended: false,
      };
      set((state) => ({ tabs: [...state.tabs, tab], activeKey: key }));
      return key;
    },

    close: (key) =>
      set((state) => {
        const index = state.tabs.findIndex((tab) => tab.key === key);
        if (index < 0) return {};
        const tabs = state.tabs.filter((tab) => tab.key !== key);
        return {
          tabs,
          activeKey: state.activeKey === key ? nextActiveKey(tabs, index) : state.activeKey,
        };
      }),

    activate: (key) => set({ activeKey: key }),

    attach: (key, hostId) =>
      set((state) => ({
        tabs: state.tabs.map((tab) => (tab.key === key ? { ...tab, hostId } : tab)),
      })),

    exit: (hostId, code) =>
      set((state) => ({
        tabs: state.tabs.map((tab) => (tab.hostId === hostId ? { ...tab, exitCode: code, ended: true } : tab)),
      })),

    reset: () => set({ tabs: [], activeKey: null }),
  }));
}

export const useTerminals = createTerminalTabs();
