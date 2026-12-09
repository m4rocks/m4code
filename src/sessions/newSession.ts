import { create } from "zustand";

import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

/**
 * The device and project the next session starts on. The Home composer reads this when no session is selected, so
 * the sidebar's "New session" button, project filter, and device selector all stay in sync.
 */
interface NewSessionTarget {
  hostId: string | null;
  projectId: string | null;
  set: (projectId: string | null, hostId?: string | null) => void;
  setHost: (hostId: string | null) => void;
}

export const useNewSessionTarget = create<NewSessionTarget>()((set) => ({
  hostId: null,
  projectId: null,
  set: (projectId, hostId) =>
    set((current) => {
      const derivedHost =
        hostId !== undefined
          ? hostId
          : projectId !== null
            ? (useAppStore.getState().projectHosts[projectId] ?? current.hostId)
            : current.hostId;
      return { projectId, hostId: derivedHost };
    }),
  setHost: (hostId) => set({ hostId, projectId: null }),
}));

/** Shows Home with `projectId` (and optional `hostId`) as the destination; null is "pick there". */
export function startNewSession(projectId: string | null, hostId?: string | null): void {
  useNewSessionTarget.getState().set(projectId, hostId);
  useSelection.getState().select(null);
}
