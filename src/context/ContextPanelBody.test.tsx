import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { ContextPanelBody } from "./ContextPanelBody";

/**
 * The panel as a whole: which sections appear for the shown session, and that the sections that need the host
 * still render while it is unreachable (this suite has no connection, so every host call fails).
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
    limitPolicy: { kind: "pause" },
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

function window(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    harness: "claude",
    id: "five-hour",
    label: "5 hour",
    usedPct: 40,
    resetsAt: null,
    windowDurationMins: 300,
    checkedAt: 1,
    pace: { kind: "onPace" },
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
  useAppStore.setState({ threads: {}, details: {}, usage: [], harnesses: [] });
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
  it("shows only the usage windows with nothing selected", () => {
    useAppStore.setState({ usage: [window()] });
    draw();
    expect(screen.getByText("Usage")).toBeTruthy();
    expect(screen.getByText("5 hour")).toBeTruthy();
    expect(screen.getByText("40%")).toBeTruthy();
    expect(screen.getByText("on pace")).toBeTruthy();
    expect(screen.queryByText("Plan")).toBeNull();
    expect(screen.queryByText("Changes")).toBeNull();
    expect(screen.queryByText("Turns")).toBeNull();
    expect(screen.queryByText("Session")).toBeNull();
  });

  it("says so when no harness reports a window", () => {
    draw();
    expect(screen.getByText("No usage limits reported.")).toBeTruthy();
  });

  it("shows every section for the selected session", async () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      usage: [window({ pace: { kind: "ahead", points: 12 } })],
      threads: { t1: thread() },
      details: {
        t1: {
          entries: [],
          state: state({
            plan: [
              { text: "Read the contract", status: "completed" },
              { text: "Wire the panel", status: "in_progress" },
            ],
            checkpoints: [{ ordinal: 0, gitRef: "refs/x", entryIndex: 0, createdAt: 1, prompt: "Start here" }],
          }),
        },
      },
    });
    draw();
    expect(screen.getByText("Plan")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.getByText("Wire the panel")).toBeTruthy();
    expect(screen.getByText("Changes")).toBeTruthy();
    expect(screen.getByText("Turns")).toBeTruthy();
    expect(screen.getByText("Start here")).toBeTruthy();
    expect(screen.getByText("Session")).toBeTruthy();
    expect(screen.getByText("12 pts ahead")).toBeTruthy();
    expect(screen.getByText("12.4k")).toBeTruthy();
    expect(screen.getByText("$0.42")).toBeTruthy();
    expect(screen.getByText("25% of 200k")).toBeTruthy();
    // Without a connection the working tree cannot be read, and the section says why instead of staying blank.
    expect(await screen.findByText(/host is not connected/)).toBeTruthy();
  });

  it("hides the plan and the turns when the session has neither", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({ threads: { t1: thread() }, details: { t1: { entries: [], state: state() } } });
    draw();
    expect(screen.queryByText("Plan")).toBeNull();
    expect(screen.queryByText("Turns")).toBeNull();
    expect(screen.getByText("Changes")).toBeTruthy();
    expect(screen.getByText("Session")).toBeTruthy();
  });

  it("links to the sessions a thread started", () => {
    useSelection.setState({ threadId: "t1" });
    const child = thread({ id: "t2", title: "Review the diff", parentId: "t1" });
    useAppStore.setState({
      threads: { t1: thread(), t2: child },
      details: { t1: { entries: [], state: state() } },
    });
    draw();
    expect(screen.getByText("Child")).toBeTruthy();
    expect(screen.getByText("Review the diff")).toBeTruthy();
  });
});
