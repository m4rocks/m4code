import { create } from "zustand";

import { api } from "./api";
import { useAppStore } from "./store";

/**
 * Which session the main pane shows. `null` shows Home (the new-session composer). Selecting fetches the
 * conversation once and subscribes to its live events; the subscription stays while the session is open.
 */
interface SelectionState {
  threadId: string | null;
  select: (id: string | null) => void;
}

async function load(id: string): Promise<void> {
  const store = useAppStore.getState();
  if (store.openThreads.includes(id)) return;
  store.openThread(id);
  try {
    const detail = await api.getThread(id);
    useAppStore.getState().setDetails(id, detail);
    void api.triageThread(id, "read").catch(() => undefined);
  } catch {
    useAppStore.getState().closeThread(id);
  }
}

export const useSelection = create<SelectionState>()((set) => ({
  threadId: null,
  select: (id) => {
    set({ threadId: id });
    if (id !== null) void load(id);
  },
}));
