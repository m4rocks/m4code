import { create } from "zustand";

import { NARROW_QUERY } from "@/hooks/useMediaQuery";
import { neighbourOf } from "@/lib/neighbour";
import { readStoredJson, writeStored } from "@/lib/storage";
import { activeSessionHostId } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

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
  /**
   * The id this client sends with `terminal.open`, so a retried open takes over this tab's shell instead of
   * spawning a second one. Regenerated whenever the tab's shell is replaced (a new folder, host or restart).
   */
  clientTerminalId: string;
  title: string;
  /** The folder the shell started in. */
  cwd: string;
  /**
   * The desktop host this tab's shell runs on, latched when the tab opens. `followHosts` moves it when the
   * scope's host explicitly changes; selecting a different session never moves it.
   */
  ownerHostId: string | null;
  /**
   * The shell is gone with its connection: the tab stays, dimmed, scrollback and all, until the user closes
   * it. A shell that exits on its own closes its tab instead (see `exit`).
   */
  ended: boolean;
  /**
   * Restored from what a previous window stored: its shell may already run on the host with scrollback, so the
   * surface attaches from the start and lets the replay draw it, instead of pulling only what follows.
   */
  recovered: boolean;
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
  /** Scopes with stored tabs still waiting for their owner host's welcome. */
  pending: Record<string, true>;
  /** Opens a tab in `scope` and makes it active; returns its key. */
  add: (scope: string, cwd: string, ownerHostId: string | null) => string;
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
  /**
   * Hears every scope's owning host. When one changes — a session re-homed to another desktop, or a different
   * device picked in the new-session composer — the shells that were on the old host start again on the new
   * one. Selecting a different session does not move any shell: only explicit host changes for the scope do.
   * `cwds` carries the folder a moved scope's shells should start in on the new host; scopes absent from it
   * keep their folder.
   */
  followHosts: (owners: Record<string, string | null>, cwds?: Record<string, string | null>) => void;
  /** Whether `key`'s shell should take the keyboard now: once after the user opened, picked or added it. */
  takeFocus: (key: string) => boolean;
  /**
   * Whether the surface with this key (`surfaceKeyOf`) was explicitly closed or replaced: its unmount kills the
   * PTY, where any other unmount only detaches it on a host that supports `terminal-reattach-v1`.
   */
  isClosing: (surfaceKey: string) => boolean;
  /**
   * Moves the stored tabs `hostId` owns into the state when `gate` holds (the host resumes terminals), and drops
   * them when it does not. Tabs whose owner has not welcomed yet stay stored. `isLocal` matches tabs that never
   * latched an owner to this host.
   */
  restoreFor: (hostId: string, gate: boolean, isLocal: boolean) => void;
  reset: () => void;
}

/** The scope of the Welcome screen, where no session is selected. Session ids are UUIDs, so it cannot clash. */
export const HOME_SCOPE = "home";

const EMPTY_SCOPE: TerminalScope = { tabs: [], activeKey: null };

const OPEN_KEY = "m4code.terminal.open";
const TABS_KEY = "m4code.terminal.tabs";
/** Stored tabs older than this are dropped unread. Far past any restart worth resuming — the host's own detached
 * TTL (minutes) is what actually bounds a restore, and this bound must never cut off tabs a fresh stop saved. */
const STALE_TABS_MS = 30 * 24 * 60 * 60 * 1000;

/** A tab as storage keeps it: no host id or ended flag, both meaningless to a window not yet open. */
interface StoredTab {
  key: string;
  clientTerminalId: string;
  title: string;
  cwd: string;
  ownerHostId: string | null;
}

interface StoredScope {
  activeKey: string | null;
  tabs: StoredTab[];
}

interface StoredTabs {
  savedAt: number;
  scopes: Record<string, StoredScope>;
}

function isStoredTab(value: unknown): value is StoredTab {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const tab = value as Record<string, unknown>;
  return (
    typeof tab.key === "string" &&
    typeof tab.clientTerminalId === "string" &&
    typeof tab.title === "string" &&
    typeof tab.cwd === "string" &&
    (typeof tab.ownerHostId === "string" || tab.ownerHostId === null)
  );
}

function readStoredTabs(): StoredTabs | null {
  const stored = readStoredJson(TABS_KEY);
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return null;
  const held = stored as Record<string, unknown>;
  if (typeof held.savedAt !== "number" || Date.now() - held.savedAt > STALE_TABS_MS) return null;
  if (held.scopes === null || typeof held.scopes !== "object" || Array.isArray(held.scopes)) return null;
  const scopes: Record<string, StoredScope> = {};
  for (const [scope, value] of Object.entries(held.scopes as Record<string, unknown>)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const raw = value as Record<string, unknown>;
    const tabs = Array.isArray(raw.tabs) ? raw.tabs.filter(isStoredTab) : [];
    if (tabs.length === 0) continue;
    scopes[scope] = { activeKey: typeof raw.activeKey === "string" ? raw.activeKey : null, tabs };
  }
  return Object.keys(scopes).length === 0 ? null : { savedAt: held.savedAt, scopes };
}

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

/**
 * The React key of a tab's terminal surface. A new folder or host changes it, remounting the xterm — which is how
 * the old shell ends — so the closing set is keyed by it, not by the tab key a moved tab keeps.
 */
export function surfaceKeyOf(tab: TerminalTab, scope: string): string {
  return `${tab.key}:${tab.cwd}:${scope}:${tab.ownerHostId ?? ""}`;
}

/** The lowest `Terminal n` no tab is using, so closing one and opening another keeps the strip readable. */
function nextTitle(titles: string[]): string {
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

function readOpen(): Record<string, true> {
  // A phone's terminal covers the conversation, so a session opens on its conversation there, never on its shell.
  if (window.matchMedia(NARROW_QUERY).matches) return {};
  const stored = readStoredJson(OPEN_KEY);
  if (!Array.isArray(stored)) return {};
  return Object.fromEntries(stored.filter((scope) => typeof scope === "string").map((scope) => [scope, true]));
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
  // What a previous window stored, until each owner host's welcome says whether it may come back.
  let stash: StoredTabs | null = persist ? readStoredTabs() : null;
  // Per-store, so two stores in one test process never hand out the same key. Started past every stored key:
  // a tab added before a restore must not reuse one, and keys match across scopes.
  let counter = 0;
  for (const held of Object.values(stash?.scopes ?? {})) {
    for (const tab of held.tabs) {
      const match = /^terminal-(\d+)$/.exec(tab.key);
      if (match !== null) counter = Math.max(counter, Number(match[1]));
    }
  }
  // Each session's folder as last heard, outside the state so hearing it re-renders nothing.
  let followed: Record<string, string> = {};
  // The tab the user just asked for. Showing a session's open terminal by switching to it does not take the keyboard.
  let focusKey: string | null = null;
  // Surfaces explicitly closed or replaced: their unmount kills the PTY rather than only detaching it.
  const closing = new Set<string>();

  const pendingFromStash = (): Record<string, true> =>
    Object.fromEntries(Object.keys(stash?.scopes ?? {}).map((scope) => [scope, true]));

  /** Storage as the union of what is still stashed and what is live now. */
  const writeTabs = (state: Pick<TerminalTabsState, "scopes">): void => {
    if (!persist) return;
    const scopes: Record<string, StoredScope> = {};
    for (const [scope, held] of Object.entries(stash?.scopes ?? {})) scopes[scope] = held;
    for (const [scope, held] of Object.entries(state.scopes)) {
      const tabs = held.tabs
        .filter((tab) => !tab.ended)
        .map((tab) => ({ key: tab.key, clientTerminalId: tab.clientTerminalId, title: tab.title, cwd: tab.cwd, ownerHostId: tab.ownerHostId }));
      if (tabs.length === 0) delete scopes[scope];
      else scopes[scope] = { activeKey: held.activeKey, tabs };
    }
    writeStored(TABS_KEY, JSON.stringify({ savedAt: Date.now(), scopes }));
  };

  /** Forgets the stored tabs of `scope`: the user asked for a shell here themselves. */
  const dropStored = (scope: string): void => {
    if (stash === null || stash.scopes[scope] === undefined) return;
    const scopes = { ...stash.scopes };
    delete scopes[scope];
    stash = Object.keys(scopes).length === 0 ? null : { ...stash, scopes };
  };

  const store = create<TerminalTabsState>()((set, get) => {
    const setOpenScopes = (open: Record<string, true>) => {
      set({ open });
      if (persist) writeStored(OPEN_KEY, JSON.stringify(Object.keys(open)));
    };
    /** Changes every tab passing `holds`. */
    const patchTabs = (holds: (tab: TerminalTab) => boolean, patch: Partial<TerminalTab>) =>
      set((state) => ({
        scopes: mapScopes(state.scopes, holds, (scope) => ({
          ...scope,
          tabs: scope.tabs.map((tab) => (holds(tab) ? { ...tab, ...patch } : tab)),
        })),
      }));
    return {
      scopes: {},
      open: persist ? readOpen() : {},
      pending: pendingFromStash(),

      add: (scope, cwd, ownerHostId) => {
        dropStored(scope);
        counter += 1;
        const key = `terminal-${counter}`;
        const current = scopeIn(get(), scope);
        const tab: TerminalTab = {
          key,
          hostId: null,
          clientTerminalId: crypto.randomUUID(),
          title: nextTitle(current.tabs.map((existing) => existing.title)),
          cwd,
          ownerHostId,
          ended: false,
          recovered: false,
        };
        set((state) => ({
          scopes: { ...state.scopes, [scope]: { tabs: [...current.tabs, tab], activeKey: key } },
          pending: pendingFromStash(),
        }));
        focusKey = key;
        return key;
      },

      close: (key) => {
        const found = Object.entries(get().scopes).find(([, scope]) => scope.tabs.some((tab) => tab.key === key));
        if (found === undefined) return;
        const [id, held] = found;
        const closed = held.tabs.find((tab) => tab.key === key);
        if (closed !== undefined) closing.add(surfaceKeyOf(closed, id));
        const tabs = held.tabs.filter((tab) => tab.key !== key);
        const wasActive = held.activeKey === key;
        const activeKey = wasActive ? neighbourOf(held.tabs.map((tab) => tab.key), key) : held.activeKey;
        // Closing the active tab hands the keyboard to the tab that takes its place, as activating one
        // does — but only when that tab is on screen to take it: a background session's tab exiting, or a
        // close behind a shut pane, must not leave a stale focusKey behind to steal the caret later.
        if (wasActive && id === currentScope() && get().open[id]) focusKey = activeKey;
        set((state) => ({ scopes: { ...state.scopes, [id]: { tabs, activeKey } } }));
      },

      activate: (key) => {
        focusKey = key;
        set((state) => ({
          scopes: mapScopes(state.scopes, (tab) => tab.key === key, (scope) => ({ ...scope, activeKey: key })),
        }));
      },

      attach: (key, hostId) => patchTabs((tab) => tab.key === key, { hostId }),

      exit: (hostId) => {
        const tab = allTabs(get()).find((candidate) => candidate.hostId === hostId);
        if (tab !== undefined) get().close(tab.key);
      },

      disconnect: (hostId) => patchTabs((tab) => tab.hostId === hostId, { ended: true }),

      restart: (key) => {
        counter += 1;
        const next = `terminal-${counter}`;
        const found = Object.entries(get().scopes).find(([, scope]) => scope.tabs.some((tab) => tab.key === key));
        if (found !== undefined) {
          const [id, held] = found;
          const replaced = held.tabs.find((tab) => tab.key === key);
          if (replaced !== undefined) closing.add(surfaceKeyOf(replaced, id));
        }
        focusKey = next;
        set((state) => ({
          scopes: mapScopes(
            state.scopes,
            (tab) => tab.key === key,
            (scope) => ({
              tabs: scope.tabs.map((tab) =>
                tab.key === key
                  ? { ...tab, key: next, hostId: null, ended: false, recovered: false, clientTerminalId: crypto.randomUUID() }
                  : tab,
              ),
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
            for (const tab of scopes[id]?.tabs ?? []) closing.add(surfaceKeyOf(tab, id));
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
            for (const tab of scope.tabs) {
              if (tab.cwd === before) closing.add(surfaceKeyOf(tab, id));
            }
            scopes[id] = {
              ...scope,
              tabs: scope.tabs.map((tab) =>
                tab.cwd === before
                  ? { ...tab, cwd: after, hostId: null, ended: false, recovered: false, clientTerminalId: crypto.randomUUID() }
                  : tab,
              ),
            };
          }
          return { scopes };
        });
      },

      followHosts: (owners, cwds = {}) => {
        set((state) => {
          const scopes = { ...state.scopes };
          let changed = false;
          for (const [id, owner] of Object.entries(owners)) {
            const scope = scopes[id];
            if (scope === undefined) continue;
            const newCwd = cwds[id];
            const tabs = scope.tabs.map((tab) => {
              // Only a host change moves a tab; a cwd entry alone never restarts a shell that kept its host.
              if (tab.ownerHostId === owner) return tab;
              changed = true;
              // A new host is a new shell: the old one ends when its xterm sees the tab's host change.
              closing.add(surfaceKeyOf(tab, id));
              return {
                ...tab,
                ownerHostId: owner,
                cwd: newCwd ?? tab.cwd,
                hostId: null,
                ended: false,
                recovered: false,
                clientTerminalId: crypto.randomUUID(),
              };
            });
            if (tabs.some((tab, i) => tab !== scope.tabs[i])) {
              scopes[id] = { ...scope, tabs };
            }
          }
          return changed ? { scopes } : {};
        });
      },

      takeFocus: (key) => {
        if (focusKey !== key) return false;
        focusKey = null;
        return true;
      },

      isClosing: (surfaceKey) => closing.has(surfaceKey),

      restoreFor: (hostId, gate, isLocal) => {
        if (stash === null) return;
        const owns = (tab: StoredTab): boolean => tab.ownerHostId === hostId || (tab.ownerHostId === null && isLocal);
        const restored: Record<string, StoredScope> = {};
        const remaining: Record<string, StoredScope> = {};
        for (const [scope, held] of Object.entries(stash.scopes)) {
          const mine = held.tabs.filter(owns);
          const theirs = held.tabs.filter((tab) => !owns(tab));
          if (mine.length > 0) restored[scope] = { activeKey: held.activeKey, tabs: mine };
          if (theirs.length > 0) remaining[scope] = { activeKey: held.activeKey, tabs: theirs };
        }
        if (Object.keys(restored).length === 0) return;
        stash = Object.keys(remaining).length === 0 ? null : { savedAt: stash.savedAt, scopes: remaining };
        set((state) => {
          const pending = pendingFromStash();
          if (!gate) return { pending };
          const scopes = { ...state.scopes };
          for (const [scope, held] of Object.entries(restored)) {
            const tabs: TerminalTab[] = held.tabs.map((tab) => ({
              key: tab.key,
              hostId: null,
              clientTerminalId: tab.clientTerminalId,
              title: tab.title,
              cwd: tab.cwd,
              ownerHostId: tab.ownerHostId,
              ended: false,
              recovered: true,
            }));
            const existing = scopes[scope];
            if (existing !== undefined) {
              // A scope that already has tabs — a second owner of the same scope welcoming late — takes the
              // stored tabs whose keys it does not have yet.
              const keys = new Set(existing.tabs.map((tab) => tab.key));
              const added = tabs.filter((tab) => !keys.has(tab.key));
              if (added.length > 0) scopes[scope] = { ...existing, tabs: [...existing.tabs, ...added] };
              continue;
            }
            scopes[scope] = {
              tabs,
              activeKey:
                held.activeKey !== null && tabs.some((tab) => tab.key === held.activeKey) ? held.activeKey : (tabs[0]?.key ?? null),
            };
            // A thread gone while the window was closed takes its scopes with it on the next follow.
            if (scope !== HOME_SCOPE) followed[scope] = tabs[0]?.cwd ?? "";
          }
          return { scopes, pending };
        });
      },

      reset: () => {
        followed = {};
        focusKey = null;
        closing.clear();
        stash = null;
        set({ scopes: {}, pending: {} });
        setOpenScopes({});
      },
    };
  });
  if (persist) store.subscribe((state) => writeTabs(state));
  return store;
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
  const state = useAppStore.getState();
  const owner = scope === HOME_SCOPE ? null : (state.threadHosts[scope] ?? null);
  useTerminals.getState().add(scope, cwd, owner ?? activeSessionHostId());
  useTerminals.getState().setOpen(scope, true);
}
