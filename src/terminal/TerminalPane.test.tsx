import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { PlatformProvider } from "@/platform/usePlatform";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { TerminalPane } from "./TerminalPane";
import { HOME_SCOPE, scopeIn, toggleTerminal, useTerminals } from "./tabs.logic";

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  cleanup();
  useTerminals.getState().reset();
  useAppStore.setState({ projects: [], threads: {}, welcome: null });
  useSelection.setState({ threadId: null });
});

const PROJECT = { id: "p1", name: "App", path: "/work/app", branch: null, remote: null, trusted: true, addedAt: 1 };

function session(id: string, cwd: string): ThreadSummary {
  return {
    id,
    projectId: "p1",
    cwd,
    title: id,
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: 1,
    lastActivity: 1,
    lastVisitedAt: 1,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
  };
}

function cwdsIn(scope: string): string[] {
  return scopeIn(useTerminals.getState(), scope).tabs.map((tab) => tab.cwd);
}

function renderPane() {
  return render(
    <PlatformProvider platform={null}>
      <TerminalPane />
    </PlatformProvider>,
  );
}

describe("TerminalPane", () => {
  it("waits for a folder before it offers a shell", () => {
    useTerminals.getState().setOpen(HOME_SCOPE, true);
    renderPane();
    expect(screen.getByText("No shell is open.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Open a terminal" }).hasAttribute("disabled")).toBe(true);
    expect(cwdsIn(HOME_SCOPE)).toHaveLength(0);
  });

  it("opens its first shell in the first project's folder with no session selected", () => {
    useTerminals.getState().setOpen(HOME_SCOPE, true);
    useAppStore.setState({ projects: [PROJECT] });
    renderPane();
    expect(cwdsIn(HOME_SCOPE)).toEqual(["/work/app"]);
  });

  it("gives each session its own shells, in its own folder, and its own open pane", () => {
    useAppStore.setState({
      projects: [PROJECT],
      threads: { s1: session("s1", "/work/app"), s2: session("s2", "/work/app/.worktrees/fix") },
    });
    useSelection.setState({ threadId: "s1" });
    renderPane();
    act(() => toggleTerminal());
    expect(cwdsIn("s1")).toEqual(["/work/app"]);

    // The other session's pane is still closed, and opening it starts a shell in that session's folder.
    act(() => useSelection.setState({ threadId: "s2" }));
    expect(cwdsIn("s2")).toHaveLength(0);
    act(() => toggleTerminal());
    expect(cwdsIn("s2")).toEqual(["/work/app/.worktrees/fix"]);
    expect(useTerminals.getState().open).toEqual({ s1: true, s2: true });

    act(() => toggleTerminal());
    expect(useTerminals.getState().open).toEqual({ s1: true });
    expect(cwdsIn("s1")).toEqual(["/work/app"]);
  });

  it("moves a session's shells along when the session moves into a worktree", () => {
    useAppStore.setState({ projects: [PROJECT], threads: { s1: session("s1", "/work/app") } });
    useSelection.setState({ threadId: "s1" });
    useTerminals.getState().setOpen("s1", true);
    renderPane();
    expect(cwdsIn("s1")).toEqual(["/work/app"]);

    act(() => useAppStore.setState({ threads: { s1: session("s1", "/work/app/.worktrees/fix") } }));
    expect(cwdsIn("s1")).toEqual(["/work/app/.worktrees/fix"]);
  });

  it("starts no shell while the pane is hidden", () => {
    useAppStore.setState({ projects: [PROJECT] });
    renderPane();
    // The pane stays mounted while hidden, so it must not spawn a shell for a pane nobody is looking at.
    expect(cwdsIn(HOME_SCOPE)).toHaveLength(0);

    act(() => toggleTerminal());
    expect(cwdsIn(HOME_SCOPE)).toEqual(["/work/app"]);
  });

  it("holds on to its shells if the window mounts it again", () => {
    useTerminals.getState().setOpen(HOME_SCOPE, true);
    useAppStore.setState({ projects: [PROJECT] });
    const first = renderPane();
    const keys = scopeIn(useTerminals.getState(), HOME_SCOPE).tabs.map((tab) => tab.key);

    first.unmount();
    renderPane();

    // The pane hides by collapsing in `PaneLayout`; a shell only ends when its tab is closed.
    expect(scopeIn(useTerminals.getState(), HOME_SCOPE).tabs.map((tab) => tab.key)).toEqual(keys);
  });
});
