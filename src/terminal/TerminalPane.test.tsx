import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { PlatformProvider } from "@/platform/usePlatform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { TerminalPane } from "./TerminalPane";
import { useTerminals } from "./tabs.logic";

afterEach(() => {
  cleanup();
  useTerminals.getState().reset();
  useAppStore.setState({ projects: [], threads: {}, welcome: null });
  useSelection.setState({ threadId: null });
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
    renderPane();
    expect(screen.getByText("No shell is open.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Open a terminal" }).hasAttribute("disabled")).toBe(true);
    expect(useTerminals.getState().tabs).toHaveLength(0);
  });

  it("opens its first shell in the selected session's folder", () => {
    useAppStore.setState({ projects: [{ id: "p1", name: "App", path: "/work/app", branch: null, remote: null, trusted: true, addedAt: 1 }] });
    renderPane();
    expect(useTerminals.getState().tabs.map((tab) => tab.cwd)).toEqual(["/work/app"]);
  });
});
