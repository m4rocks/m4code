import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { SubagentPane } from "./SubagentPane";

const detailsMock = vi.hoisted(() => ({
  loadThread: vi.fn(() => Promise.resolve()),
  releaseThread: vi.fn(),
}));

vi.mock("@/runtime/details", () => ({
  loadThread: detailsMock.loadThread,
  releaseThread: detailsMock.releaseThread,
}));

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "sub-1",
    projectId: null,
    cwd: "/work/app",
    title: "Refactor layout",
    harness: "codex",
    model: "gpt-5.4",
    effort: null,
    permission: null,
    status: "working",
    statusReason: null,
    createdAt: 1,
    lastActivity: 2,
    lastVisitedAt: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    parentId: "parent-1",
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    position: null,
    currentStep: "Read src/shell/Shell.tsx",
    ...overrides,
  };
}

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

beforeEach(() => {
  detailsMock.loadThread.mockClear();
  detailsMock.releaseThread.mockClear();
  useSelection.setState({ threadId: "parent-1" });
  useShellLayout.setState({ split: { kind: "subagent", threadId: "sub-1" } });
  useAppStore.setState({ threads: { "sub-1": thread() }, details: {} });
});

afterEach(cleanup);

describe("SubagentPane", () => {
  it("renders a read-only pane without a composer, subscribes on mount, and closes on ×", () => {
    const { unmount } = render(<SubagentPane threadId="sub-1" />);

    expect(detailsMock.loadThread).toHaveBeenCalledWith("sub-1");
    expect(screen.getAllByLabelText("Codex").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Refactor layout").length).toBeGreaterThan(0);
    expect(screen.getByText("Read-only")).toBeTruthy();
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByText("Read src/shell/Shell.tsx")).toBeTruthy();
    // Strictly non-interactable: no message input / composer.
    expect(screen.queryByRole("textbox")).toBeNull();

    fireEvent.click(screen.getByLabelText("Close subagent pane"));
    expect(useShellLayout.getState().split).toBeNull();

    unmount();
    expect(detailsMock.releaseThread).toHaveBeenCalledWith("sub-1");
  });

  it("renders native harness subagent tool output read-only", () => {
    useAppStore.setState({
      threads: { "parent-1": thread({ id: "parent-1", parentId: null, harness: "claude", title: "Parent" }) },
      details: {
        "parent-1": {
          entries: [
            {
              Tool: {
                id: "call-7",
                title: "Explore shell architecture",
                kind: "other",
                status: "Done",
                content: [{ Text: "Found PaneLayout and Shell." }],
                locations: [],
                subagent: "Explore",
              },
            },
          ],
          state: null,
        },
      },
    });

    render(<SubagentPane threadId="parent-1" toolCallId="call-7" />);

    expect(detailsMock.loadThread).not.toHaveBeenCalled();
    expect(screen.getByText("Read-only")).toBeTruthy();
    expect(screen.getByText("Done")).toBeTruthy();
    expect(screen.getByText("Found PaneLayout and Shell.")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
