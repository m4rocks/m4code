import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { Home } from "./Home";

vi.mock("@/runtime/api", () => ({
  api: {
    searchFiles: () => Promise.resolve([]),
    createThread: () => Promise.resolve(null),
  },
}));

vi.mock("@/composer/upload", () => ({ uploadAttachment: () => Promise.resolve(null) }));

function thread(overrides: Partial<ThreadSummary>): ThreadSummary {
  return {
    id: "t1",
    projectId: "p1",
    cwd: "/work/one",
    title: "A session",
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: 0,
    lastActivity: 0,
    lastVisitedAt: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    ...overrides,
  };
}

function renderHome() {
  return render(
    <TooltipProvider>
      <Home />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  useAppStore.setState({
    threads: {},
    details: {},
    projects: [
      { id: "p1", name: "One", path: "/work/one", branch: null, remote: null, trusted: true, addedAt: 1 },
    ],
    harnesses: [
      {
        harness: "claude",
        name: "Claude Code",
        enabled: true,
        problem: null,
        models: [{ id: "opus", name: "Opus" }],
        efforts: ["low"],
        permissions: ["read-only", "auto", "full-access"],
        capabilities: [],
      },
    ],
  });
});

afterEach(cleanup);

describe("Home", () => {
  it("asks what we are working on and shows the new-session composer", () => {
    renderHome();
    expect(screen.getByRole("heading", { name: "What are we working on?" })).toBeTruthy();
    expect(screen.getByLabelText("First message")).toBeTruthy();
  });

  it("lists the sessions last worked on, newest first, and selects one on click", async () => {
    useAppStore.setState({
      threads: {
        older: thread({ id: "older", title: "Older", lastActivity: 100 }),
        newer: thread({ id: "newer", title: "Newer", lastActivity: 500 }),
      },
    });
    renderHome();

    const rows = await screen.findAllByRole("button", { name: /Older|Newer/ });
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Newer"),
      expect.stringContaining("Older"),
    ]);
    fireEvent.click(rows[0]);
    expect(useSelection.getState().threadId).toBe("newer");
  });
});
