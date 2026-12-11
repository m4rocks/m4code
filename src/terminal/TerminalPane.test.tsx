import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { PlatformProvider } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { DEFAULT_LAYOUT, useShellLayout } from "@/shell/layout";

import { TerminalPane } from "./TerminalPane";
import { useTerminals } from "./tabs.logic";

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  cleanup();
  useTerminals.getState().reset();
  useAppStore.setState({ projects: [], threads: {}, welcome: null });
  useSelection.setState({ threadId: null });
  useShellLayout.setState(DEFAULT_LAYOUT);
});

function renderPane() {
  return render(
    <PlatformProvider platform={null}>
      <TerminalPane />
    </PlatformProvider>,
  );
}

describe("TerminalPane", () => {
  it("waits for a folder before it offers a shell", () => {
    useShellLayout.setState({ terminalOpen: true });
    renderPane();
    expect(screen.getByText("No shell is open.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Open a terminal" }).hasAttribute("disabled")).toBe(true);
    expect(useTerminals.getState().tabs).toHaveLength(0);
  });

  it("opens its first shell in the selected session's folder", () => {
    useShellLayout.setState({ terminalOpen: true });
    useAppStore.setState({ projects: [{ id: "p1", name: "App", path: "/work/app", branch: null, remote: null, trusted: true, addedAt: 1 }] });
    renderPane();
    expect(useTerminals.getState().tabs.map((tab) => tab.cwd)).toEqual(["/work/app"]);
  });

  it("starts no shell while the pane is hidden", () => {
    useAppStore.setState({ projects: [{ id: "p1", name: "App", path: "/work/app", branch: null, remote: null, trusted: true, addedAt: 1 }] });
    renderPane();
    // The pane stays mounted while hidden, so it must not spawn a shell for a pane nobody is looking at.
    expect(useTerminals.getState().tabs).toHaveLength(0);

    act(() => useShellLayout.getState().toggleTerminal());
    expect(useTerminals.getState().tabs.map((tab) => tab.cwd)).toEqual(["/work/app"]);
  });

  it("holds on to its shells if the window mounts it again", () => {
    useShellLayout.setState({ terminalOpen: true });
    useAppStore.setState({ projects: [{ id: "p1", name: "App", path: "/work/app", branch: null, remote: null, trusted: true, addedAt: 1 }] });
    const first = renderPane();
    const keys = useTerminals.getState().tabs.map((tab) => tab.key);

    first.unmount();
    renderPane();

    // The pane hides by collapsing in `PaneLayout`; a shell only ends when its tab is closed.
    expect(useTerminals.getState().tabs.map((tab) => tab.key)).toEqual(keys);
  });
});
