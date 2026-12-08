import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { Home } from "./Home";

const importerPreview = vi.fn();
const runImporter = vi.fn();

vi.mock("@/runtime/api", () => ({
  api: {
    importerPreview: (...args: unknown[]) => importerPreview(...args),
    runImporter: (...args: unknown[]) => runImporter(...args),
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
    limitPolicy: { kind: "pause" },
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
  importerPreview.mockReset().mockResolvedValue({ projects: 0, threads: 0, path: null });
  runImporter.mockReset().mockResolvedValue({ projects: 1, threads: 2 });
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
  it("asks what to build and shows the new-session composer", () => {
    renderHome();
    expect(screen.getByRole("heading", { name: "What should we build?" })).toBeTruthy();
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

  it("offers the legacy sessions the host found and imports them", async () => {
    importerPreview.mockResolvedValue({ projects: 3, threads: 2, path: "/old" });
    renderHome();

    const offer = await screen.findByText(/Found 2 sessions in 3 projects from an earlier m4code\./);
    expect(offer).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Import them" }));
    await waitFor(() => expect(runImporter).toHaveBeenCalledTimes(1));
  });

  it("stays quiet when there is nothing to import", async () => {
    renderHome();
    await waitFor(() => expect(importerPreview).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Import them" })).toBeNull();
  });
});
