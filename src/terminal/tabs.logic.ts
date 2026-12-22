import { create } from "zustand";

import { NARROW_QUERY } from "@/hooks/useMediaQuery";
import { useSelection } from "@/runtime/selection";

/**
 * The terminal pane's tabs, kept per session. Every tab is a shell process on the host; this is the list the strip
 * draws, plus the host id the pane uses to route output. Each session has its own tabs and its own open or closed
 * pane, and the Welcome screen (no session selected) has one more scope of its own. Switching sessions leaves the
 * other sessions' shells running, out of sight.
 *
 * It lives outside React so a tab keeps its identity while the pane re-renders, and so `close` can settle which tab
 * becomes active without the component tracking indices. Tab keys are unique across scopes, so a key alone finds its
 * tab.
 */

export interface TerminalTab {
  /** Stable key for the strip and the tab's xterm instance; it outlives the host id arriving. */
  key: string;
  /** The host's terminal id, null until `terminal.open` answers. */
  hostId: string | null;
  title: string;
  /** The folder the shell started in. */
  cwd: string;
  /**
   * The shell is gone with its connection: the tab stays, dimmed, scrollback and all, until the user closes
   * it. A shell that exits on its own closes its tab instead (see `exit`).
   */
  ended: boolean;
}

/** One session's terminals. */
export interface TerminalScope {
  tabs: TerminalTab[];
  activeKey: string | null;
}

export interface TerminalTabsState {
  scopes: Record<string, TerminalScope>;
  /** The scopes whose pane is open. */
  open: Record<string, true>;
  /** Opens a tab in `scope` and makes it active; returns its key. */
  add: (scope: string, cwd: string) => string;
  close: (key: string) => void;
  activate: (key: string) => void;
  /** Records the host id `terminal.open` answered with. */
  attach: (key: string, hostId: string) => void;
  /** Closes the tab whose shell exited. */
  exit: (hostId: string) => void;
  /** Marks the tab whose shell was lost with its connection, leaving it on screen until closed by hand. */
  disconnect: (hostId: string) => void;
  /** Puts a new shell, in the same folder, in the place of one that was lost with its connection. */
  restart: (key: string) => void;
  setOpen: (scope: string, open: boolean) => void;
  toggle: (scope: string) => void;
  /**
   * Hears every session's folder. When one moves (into a worktree, or back to the main checkout), the shells that
   * were in its old folder start again in the new one. A missing or closed (null) session takes its shells and its open pane
   * with it.
   */
  follow: (cwds: Record<string, string | null>) => void;
  /** Whether `key`'s shell should take the keyboard now: once after the user opened, picked or added it. */
  takeFocus: (key: string) => boolean;
  reset: () => void;
}

/** The scope of the Welcome screen, where no session is selected. Session ids are UUIDs, so it cannot clash. */
export const HOME_SCOPE = "home";

const EMPTY_SCOPE: TerminalScope = { tabs: [], activeKey: null };

const OPEN_KEY = "m4code.terminal.open";

export function scopeOf(threadId: string | null): string {
  return threadId ?? HOME_SCOPE;
}

export function scopeIn(state: Pick<TerminalTabsState, "scopes">, scope: string): TerminalScope {
  return state.scopes[scope] ?? EMPTY_SCOPE;
}

/** Every tab in every scope: the pane keeps them all mounted, so a session's shells survive switching away. */
export function allTabs(state: Pick<TerminalTabsState, "scopes">): TerminalTab[] {
  return Object.values(state.scopes).flatMap((scope) => scope.tabs);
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

function readOpen(): Record<string, true> {
  // A phone's terminal covers the conversation, so a session opens on its conversation there, never on its shell.
  if (window.matchMedia(NARROW_QUERY).matches) return {};
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]");
    if (!Array.isArray(stored)) return {};
    return Object.fromEntries(stored.filter((scope) => typeof scope === "string").map((scope) => [scope, true]));
  } catch {
    return {};
  }
}

function saveOpen(open: Record<string, true>): void {
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(Object.keys(open)));
  } catch {
    // A device that refuses storage forgets which panes were open.
  }
}

/** Applies `change` to every scope that holds a tab passing `holds`. */
function mapScopes(
  scopes: Record<string, TerminalScope>,
  holds: (tab: TerminalTab) => boolean,
  change: (scope: TerminalScope) => TerminalScope,
): Record<string, TerminalScope> {
  const next: Record<string, TerminalScope> = {};
  for (const [id, scope] of Object.entries(scopes)) next[id] = scope.tabs.some(holds) ? change(scope) : scope;
  return next;
}

/** `persist` keeps which panes are open across restarts; the app's own store does, a test's does not. */
export function createTerminalTabs({ persist = false }: { persist?: boolean } = {}) {
  // Per-store, so two stores in one test process never hand out the same key.
  let counter = 0;
  // Each session's folder as last heard, outside the state so hearing it re-renders nothing.
  let followed: Record<string, string> = {};
  // The tab the user just asked for. Showing a session's open terminal by switching to it does not take the keyboard.
  let focusKey: string | null = null;
  return create<TerminalTabsState>()((set, get) => {
    const setOpenScopes = (open: Record<string, true>) => {
      set({ open });
      if (persist) saveOpen(open);
    };
    return {
      scopes: {},
      open: persist ? readOpen() : {},

      add: (scope, cwd) => {
        counter += 1;
        const key = `terminal-${counter}`;
        const current = scopeIn(get(), scope);
        const tab: TerminalTab = {
          key,
          hostId: null,
          title: nextTitle(current.tabs.map((existing) => existing.title)),
          cwd,
          ended: false,
        };
        set((state) => ({ scopes: { ...state.scopes, [scope]: { tabs: [...current.tabs, tab], activeKey: key } } }));
        focusKey = key;
        return key;
      },

      close: (key) => {
        // Closing the active tab hands the keyboard to the tab that takes its place, as activating one
        // does — but only when that tab is on screen to take it: a background session's tab exiting, or a
        // close behind a shut pane, must not leave a stale focusKey behind to steal the caret later.
        const found = Object.entries(get().scopes).find(([, scope]) =>
          scope.tabs.some((tab) => tab.key === key),
        );
        if (
          found !== undefined &&
          found[1].activeKey === key &&
          found[0] === currentScope() &&
          get().open[found[0]] === true
        ) {
          const held = found[1];
          const index = held.tabs.findIndex((tab) => tab.key === key);
          focusKey = nextActiveKey(
            held.tabs.filter((tab) => tab.key !== key),
            index,
          );
        }
        set((state) => ({
          scopes: mapScopes(
            state.scopes,
            (tab) => tab.key === key,
            (scope) => {
              const index = scope.tabs.findIndex((tab) => tab.key === key);
              const tabs = scope.tabs.filter((tab) => tab.key !== key);
              return { tabs, activeKey: scope.activeKey === key ? nextActiveKey(tabs, index) : scope.activeKey };
            },
          ),
        }));
      },

      activate: (key) => {
        focusKey = key;
        set((state) => ({
          scopes: mapScopes(state.scopes, (tab) => tab.key === key, (scope) => ({ ...scope, activeKey: key })),
        }));
      },

      attach: (key, hostId) =>
        set((state) => ({
          scopes: mapScopes(
            state.scopes,
            (tab) => tab.key === key,
            (scope) => ({ ...scope, tabs: scope.tabs.map((tab) => (tab.key === key ? { ...tab, hostId } : tab)) }),
          ),
        })),

      exit: (hostId) => {
        const tab = allTabs(get()).find((candidate) => candidate.hostId === hostId);
        if (tab !== undefined) get().close(tab.key);
      },

      disconnect: (hostId) =>
        set((state) => ({
          scopes: mapScopes(
            state.scopes,
            (tab) => tab.hostId === hostId,
            (scope) => ({
              ...scope,
              tabs: scope.tabs.map((tab) => (tab.hostId === hostId ? { ...tab, ended: true } : tab)),
            }),
          ),
        })),

      restart: (key) => {
        counter += 1;
        const next = `terminal-${counter}`;
        focusKey = next;
        set((state) => ({
          scopes: mapScopes(
            state.scopes,
            (tab) => tab.key === key,
            (scope) => ({
              tabs: scope.tabs.map((tab) => (tab.key === key ? { ...tab, key: next, hostId: null, ended: false } : tab)),
              activeKey: scope.activeKey === key ? next : scope.activeKey,
            }),
          ),
        }));
      },

      setOpen: (scope, open) => {
        if (Boolean(get().open[scope]) === open) return;
        if (open) focusKey = scopeIn(get(), scope).activeKey;
        const next = { ...get().open };
        if (open) next[scope] = true;
        else delete next[scope];
        setOpenScopes(next);
      },

      toggle: (scope) => get().setOpen(scope, !get().open[scope]),

      follow: (sessions) => {
        const cwds: Record<string, string> = {};
        const closed: string[] = [];
        for (const [id, cwd] of Object.entries(sessions)) {
          if (cwd !== null) cwds[id] = cwd;
          else if (get().scopes[id] || get().open[id]) closed.push(id);
        }
        const moved: [string, string, string][] = [];
        for (const [id, cwd] of Object.entries(cwds)) {
          const before = followed[id];
          if (before !== undefined && before !== cwd) moved.push([id, before, cwd]);
        }
        // Only a session heard before can be gone: one restored from storage before the list loads is kept.
        const gone = Object.keys(followed).filter((id) => !(id in sessions)).concat(closed);
        followed = cwds;
        if (gone.length > 0) {
          // Unmounting a tab's xterm closes its shell on the host.
          const scopes = { ...get().scopes };
          const open = { ...get().open };
          for (const id of gone) {
            delete scopes[id];
            delete open[id];
          }
          set({ scopes });
          if (Object.keys(open).length !== Object.keys(get().open).length) setOpenScopes(open);
        }
        if (moved.length === 0) return;
        set((state) => {
          const scopes = { ...state.scopes };
          for (const [id, before, after] of moved) {
            const scope = scopes[id];
            if (scope === undefined) continue;
            // A new folder is a new shell: the old one ends when its xterm sees the tab's folder change.
            scopes[id] = {
              ...scope,
              tabs: scope.tabs.map((tab) =>
                tab.cwd === before ? { ...tab, cwd: after, hostId: null, ended: false } : tab,
              ),
            };
          }
          return { scopes };
        });
      },

      takeFocus: (key) => {
        if (focusKey !== key) return false;
        focusKey = null;
        return true;
      },

      reset: () => {
        followed = {};
        focusKey = null;
        set({ scopes: {} });
        setOpenScopes({});
      },
    };
  });
}

export const useTerminals = createTerminalTabs({ persist: true });

/** The scope of the session on screen. */
export function currentScope(): string {
  return scopeOf(useSelection.getState().threadId);
}

export function useCurrentScope(): string {
  return useSelection((state) => scopeOf(state.threadId));
}

/** Whether the session on screen has its terminal open. */
export function useTerminalOpen(): boolean {
  const scope = useCurrentScope();
  return useTerminals((state) => state.open[scope] === true);
}

/** Opens or closes the terminal of the session on screen. */
export function toggleTerminal(): void {
  useTerminals.getState().toggle(currentScope());
}

/** Hides every session's terminal, leaving the shells running. */
export function hideTerminals(): void {
  const { open, setOpen } = useTerminals.getState();
  for (const scope of Object.keys(open)) setOpen(scope, false);
}

/** Opens a new shell in `cwd` for the session on screen, and shows its terminal. */
export function openTerminalIn(cwd: string): void {
  const scope = currentScope();
  useTerminals.getState().add(scope, cwd);
  useTerminals.getState().setOpen(scope, true);
}
