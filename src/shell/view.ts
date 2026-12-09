import { create } from "zustand";

/**
 * What the main area shows: the open session (or Home), or the GitHub pane. The GitHub pane takes the room the
 * conversation and the inspector share, as it did in the old app, and gives it back when it closes.
 */

export type MainView = "session" | "github";

export interface ShellViewState {
  main: MainView;
  openGithub: () => void;
  closeGithub: () => void;
}

export const useShellView = create<ShellViewState>()((set) => ({
  main: "session",
  openGithub: () => set({ main: "github" }),
  closeGithub: () => set({ main: "session" }),
}));
