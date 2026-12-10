import { create } from "zustand";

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

export const useSelection = create<SelectionState>()((set, get) => ({
  threadId: null,
  select: (id) => {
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
