import { create } from "zustand";

import { NARROW_QUERY } from "@/hooks/useMediaQuery";
import { readStored, writeStored } from "@/lib/storage";
import { showsUnreadDot } from "@/sessions/sessionList.logic";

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
  /**
   * Set when the open session was opened on a finished turn nobody had read, which the conversation then shows from the
   * start of its reply. A new object each time, so opening the same session again counts again.
   */
  unreadReply: object | null;
  /**
   * `returning`: the reader comes back from elsewhere, by a notice or from a phone's list, so what the session already
   * open did meanwhile was not seen either.
   */
  select: (id: string | null, returning?: boolean) => void;
}

/** Asked before the session is marked read, which opening it does at once. */
function unreadReplyOf(id: string | null): object | null {
  const thread = id === null ? undefined : useAppStore.getState().threads[id];
  return thread !== undefined && showsUnreadDot(thread, Date.now()) ? {} : null;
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
  const lastId = launchThreadId ?? (opensOnList() ? null : readStored(LAST_THREAD_KEY));
  if (!lastId) {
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
  unreadReply: null,
  select: (id, returning = false) => {
    userSelected = true;
    writeStored(LAST_THREAD_KEY, id);
    const previous = get().threadId;
    set(previous !== id || returning ? { threadId: id, unreadReply: unreadReplyOf(id) } : { threadId: id });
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
