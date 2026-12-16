import { create } from "zustand";

import { NARROW_QUERY } from "@/hooks/useMediaQuery";

import { api } from "./api";
import { loadThread, releaseThread } from "./details";
import { patchThreadOptimistic, useAppStore } from "./store";

/**
 * Which session the main pane shows. `null` shows Home (the new-session composer). Exactly one thread is open in
 * this client at a time: selecting one releases the previous subscription and its conversation, so the socket
 * only carries events for what is on screen.
 */
interface SelectionState {
  threadId: string | null;
  select: (id: string | null) => void;
}

function markReadOptimistically(id: string): void {
  const thread = useAppStore.getState().threads[id];
  if (thread !== undefined && thread.lastActivity > (thread.lastVisitedAt ?? 0)) {
    patchThreadOptimistic(id, (current) => ({
      ...current,
      lastVisitedAt: Math.max(Date.now(), current.lastActivity),
    }));
  }
}

const LAST_THREAD_KEY = "m4code.selection.threadId";

let selectionRestored = false;
let userSelected = false;
/** The session a launch asked for (`restoreToThread`), which a phone opens too. */
let launchThreadId: string | null = null;

/** A phone opens on its session list, so it reopens no session behind it: that would also mark it read unseen. */
function opensOnList(): boolean {
  return typeof matchMedia === "function" && matchMedia(NARROW_QUERY).matches;
}

function readLastThreadId(): string | null {
  try {
    const raw = localStorage.getItem(LAST_THREAD_KEY);
    return raw && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function writeLastThreadId(id: string | null): void {
  try {
    if (id === null) localStorage.removeItem(LAST_THREAD_KEY);
    else localStorage.setItem(LAST_THREAD_KEY, id);
  } catch {
    // Private browsing or blocked storage: simply forget the last session.
  }
}

/**
 * Restores the session that was open when the app was last closed, or the one a launch named, once a host welcome
 * brings it in. A phone restores only a named one. Does nothing if the user has already picked a session (or
 * navigated to Home) since startup.
 */
export function tryRestoreSelection(): void {
  if (selectionRestored || userSelected) return;
  if (useSelection.getState().threadId !== null) {
    selectionRestored = true;
    return;
  }
  const lastId = launchThreadId ?? (opensOnList() ? null : readLastThreadId());
  if (lastId === null) {
    selectionRestored = true;
    return;
  }
  if (useAppStore.getState().threads[lastId] !== undefined) {
    selectionRestored = true;
    useSelection.getState().select(lastId);
  }
}

/**
 * Makes the startup restore open `id` instead of the last session, once a host has listed it: a session named before
 * any host said hello cannot be routed to the host that has it.
 */
export function restoreToThread(id: string): void {
  launchThreadId = id;
}

/** Resets the one-shot startup restore state, for unit tests. */
export function resetSelectionRestore(): void {
  selectionRestored = false;
  userSelected = false;
  launchThreadId = null;
}

export const useSelection = create<SelectionState>()((set, get) => ({
  threadId: null,
  select: (id) => {
    userSelected = true;
    writeLastThreadId(id);
    const previous = get().threadId;
    set({ threadId: id });
    if (previous !== null && previous !== id) {
      // Everything that arrived while it was on screen was seen: leaving it must not leave it unread.
      markReadOptimistically(previous);
      void api.triageThread(previous, "read").catch(() => undefined);
      releaseThread(previous);
    }
    if (id === null) {
      return;
    }
    const owner = useAppStore.getState().threadHosts[id] ?? null;
    if (owner !== null) {
      useAppStore.getState().setActiveSessionHost(owner);
    }
    // Every select, not only the first: an agent reply to the thread already on screen must clear its unread dot.
    markReadOptimistically(id);
    void api.triageThread(id, "read").catch(() => undefined);
    void loadThread(id);
  },
}));
