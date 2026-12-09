import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
 * The panel as a whole: the actions on the folder in front of you, the agent's outline, and the session's status.
 * With nothing selected the actions are aimed at the folder a new session would start in, and the status card says
 * there is no session.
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
  useShellLayout.setState({ expanded: null, terminalOpen: false });
});

afterEach(() => {
  cleanup();
});

function draw() {
  // The editors row asks the host once per window; a client of its own keeps each test's cache empty.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ContextPanelBody />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("ContextPanelBody", () => {
  it("draws only the actions with nothing selected", () => {
    draw();
    expect(screen.getByText("Actions")).toBeTruthy();
    expect(screen.getByText("Editor mode")).toBeTruthy();
    expect(screen.getByText("Show shell")).toBeTruthy();
    expect(screen.getByText("GitHub")).toBeTruthy();
    // No session: the status card still stands, and says so.
    expect(screen.getByText("Status")).toBeTruthy();
    expect(screen.getByText("no session")).toBeTruthy();
    // Without a reading of the folder there is nothing to draw about the plan.
    expect(screen.queryByText("Outline")).toBeNull();
  });

  it("shows the outline of the reader's prompts and the status for the selected session", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: { t1: thread() },
      details: {
        t1: {
          entries: [
            { User: "Read the contract\nand then the rest" },
            { Agent: "Done." },
            { User: "Wire the panel" },
          ],
          state: state({ plan: [{ text: "Read the contract", status: "completed" }] }),
        },
      },
    });
    draw();
    expect(screen.getByText("Outline")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    // The preview is the prompt's first non-empty line, as the old outline read it.
    expect(screen.getByText("Read the contract")).toBeTruthy();
    expect(screen.getByText("#2")).toBeTruthy();
    expect(screen.getByText("Wire the panel")).toBeTruthy();
    expect(screen.getByText("Status")).toBeTruthy();
    expect(screen.getByText("12.4k")).toBeTruthy();
    expect(screen.getByText("$0.42")).toBeTruthy();
    expect(screen.getByText("25%")).toBeTruthy();
    expect(screen.getByText("50k of 200k tokens")).toBeTruthy();
  });

  it("hides the outline when the session has none", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({ threads: { t1: thread() }, details: { t1: { entries: [], state: state() } } });
    draw();
    expect(screen.queryByText("Outline")).toBeNull();
    expect(screen.getByText("Status")).toBeTruthy();
  });

  it("toggles the shell from its action", () => {
    draw();
    fireEvent.click(screen.getByText("Show shell"));
    expect(screen.getByText("Hide shell")).toBeTruthy();
    fireEvent.click(screen.getByText("Hide shell"));
    expect(screen.getByText("Show shell")).toBeTruthy();
  });
});
