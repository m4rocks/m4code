import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import { TooltipProvider } from "@/ui/tooltip";

import { ContextPanelBody } from "./ContextPanelBody";

/**
 * The panel as a whole: the actions on the folder in front of you, the agent's plan, and the session's status.
 * With nothing selected the actions stand alone, aimed at the folder a new session would start in.
 */

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "t1",
    projectId: null,
    cwd: "/work/app",
    title: "Thread one",
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: 1,
    lastActivity: 2,
    lastVisitedAt: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 12_400,
    costUsd: 0.42,
    context: { used: 50_000, size: 200_000 },
    ...overrides,
  };
}

function state(overrides: Partial<ThreadState> = {}): ThreadState {
  return {
    plan: [],
    commands: [],
    config: [],
    modes: [],
    mode: null,
    cacheUsage: {
      turns: 0,
      input_tokens: 0,
      cached_read_tokens: 0,
      cached_write_tokens: 0,
      output_tokens: 0,
      last_input_tokens: 0,
      last_cached_read_tokens: 0,
      last_cached_write_tokens: 0,
    },
    pending: [],
    queued: [],
    turnStartedAt: null,
    checkpoints: [],
    configErrors: [],
    ...overrides,
  };
}

beforeAll(() => {
  // Radix's scroll area measures its viewport; happy-dom has no ResizeObserver.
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
  useSelection.setState({ threadId: null });
  useAppStore.setState({ threads: {}, details: {}, usage: [], harnesses: [], projects: [] });
  useShellLayout.setState({ editorOpen: false, terminalOpen: false });
});

afterEach(() => {
  cleanup();
});

function draw() {
  return render(
    <TooltipProvider>
      <ContextPanelBody />
    </TooltipProvider>,
  );
}

describe("ContextPanelBody", () => {
  it("draws only the actions with nothing selected", () => {
    draw();
    expect(screen.getByText("Actions")).toBeTruthy();
    expect(screen.getByText("Editor mode")).toBeTruthy();
    expect(screen.getByText("Show terminal")).toBeTruthy();
    expect(screen.getByText("GitHub")).toBeTruthy();
    // No session, so nothing to say about one; and without a connection the folder's tree is unknown, which
    // leaves out the git actions instead of drawing dead buttons.
    expect(screen.queryByText("Status")).toBeNull();
    expect(screen.queryByText("Plan")).toBeNull();
    expect(screen.queryByText("Commit & push")).toBeNull();
    expect(screen.queryByText("Pull")).toBeNull();
  });

  it("shows the plan and the status for the selected session", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: { t1: thread() },
      details: {
        t1: {
          entries: [],
          state: state({
            plan: [
              { text: "Read the contract", status: "completed" },
              { text: "Wire the panel", status: "in_progress" },
            ],
          }),
        },
      },
    });
    draw();
    expect(screen.getByText("Plan")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.getByText("Wire the panel")).toBeTruthy();
    expect(screen.getByText("Status")).toBeTruthy();
    expect(screen.getByText("12.4k")).toBeTruthy();
    expect(screen.getByText("$0.42")).toBeTruthy();
    expect(screen.getByText("25% of 200k")).toBeTruthy();
  });

  it("hides the plan when the session has none", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({ threads: { t1: thread() }, details: { t1: { entries: [], state: state() } } });
    draw();
    expect(screen.queryByText("Plan")).toBeNull();
    expect(screen.getByText("Status")).toBeTruthy();
  });

  it("toggles the terminal from its action", () => {
    draw();
    fireEvent.click(screen.getByText("Show terminal"));
    expect(screen.getByText("Hide terminal")).toBeTruthy();
    fireEvent.click(screen.getByText("Hide terminal"));
    expect(screen.getByText("Show terminal")).toBeTruthy();
  });
});
