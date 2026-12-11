import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { findCommand, runCommand } from "@/shell/commands/registry";

import { SessionsPanel } from "@/sessions/SessionsPanel";

import "./sessionCommands";

/**
 * The session commands answer to the keyboard whether or not the sidebar is in the tree, and mounting the sidebar
 * twice (a narrow window draws it as a sheet as well) must not unregister them.
 */

const NOW = Date.now();
const MINUTE = 60_000;

const IDS = ["threads.new", "threads.next", "threads.previous", "threads.archive", "threads.snooze"];

function thread(id: string, title: string, lastActivity: number): ThreadSummary {
  return {
    id,
    projectId: "p1",
    cwd: "/work/app",
    title,
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: NOW - 60 * MINUTE,
    lastActivity,
    lastVisitedAt: NOW,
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

function seed(): void {
  const threads = [thread("one", "One", NOW - 5 * MINUTE), thread("two", "Two", NOW - MINUTE)];
  useAppStore.setState({
    projects: [{ id: "p1", name: "app", path: "/work/app", branch: "main", remote: null, trusted: true, addedAt: 1 }],
    threads: Object.fromEntries(threads.map((entry) => [entry.id, entry])),
  });
}

beforeEach(() => {
  useSelection.setState({ threadId: null });
  seed();
});

afterEach(() => {
  cleanup();
});

describe("session commands", () => {
  it("are registered without the sidebar", () => {
    for (const id of IDS) expect(findCommand(id), id).toBeDefined();
    expect(findCommand("threads.next")?.shortcut).toBe("mod+alt+arrowdown");
  });

  it("survive the sidebar being mounted and unmounted, twice over", () => {
    const sidebar = render(<SessionsPanel />);
    const sheet = render(<SessionsPanel />);
    sheet.unmount();
    sidebar.unmount();

    for (const id of IDS) expect(findCommand(id), id).toBeDefined();
  });

  it("steps through the sessions and wraps", () => {
    runCommand("threads.next");
    const first = useSelection.getState().threadId;
    expect(first).not.toBeNull();

    runCommand("threads.next");
    const second = useSelection.getState().threadId;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);

    runCommand("threads.previous");
    expect(useSelection.getState().threadId).toBe(first);

    // Two sessions, so a third step comes back round to where it started.
    runCommand("threads.next");
    runCommand("threads.next");
    expect(useSelection.getState().threadId).toBe(first);
  });
});
