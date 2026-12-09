import { create } from "zustand";

/**
 * What the main area shows: the open session (or Home), or the GitHub pane. The GitHub pane takes the room the
 * conversation and the inspector share, as it did in the old app, and gives it back when it closes.
 */

type MainView = "session" | "github";

interface ShellViewState {
  main: MainView;
  /**
   * The folder the GitHub pane was opened for. The old app opened it from a session's actions, so the pane always
   * showed that session's repository; kept here, it does not follow the selection afterwards.
   */
  githubCwd: string | null;
  openGithub: (cwd: string | null) => void;
  closeGithub: () => void;
}

export const useShellView = create<ShellViewState>()((set) => ({
  main: "session",
  githubCwd: null,
  openGithub: (cwd) => set({ main: "github", githubCwd: cwd }),
  closeGithub: () => set({ main: "session", githubCwd: null }),
}));
