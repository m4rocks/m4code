import { create } from "zustand";

import { useSelection } from "@/runtime/selection";

/**
 * The project the next session starts in. The Home composer reads it when no session is selected, so the
 * list's "new session in this project" button and the palette's `threads.new` both land on Home first.
 */
interface NewSessionTarget {
  projectId: string | null;
  set: (projectId: string | null) => void;
}

export const useNewSessionTarget = create<NewSessionTarget>()((set) => ({
  projectId: null,
  set: (projectId) => set({ projectId }),
}));

/** Shows Home with `projectId` as the destination; null is "pick a project there". */
export function startNewSession(projectId: string | null): void {
  useNewSessionTarget.getState().set(projectId);
  useSelection.getState().select(null);
}
