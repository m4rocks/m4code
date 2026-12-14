import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import { TooltipProvider } from "@/ui/tooltip";

import { ContextPanelBody } from "./ContextPanelBody";

const host = vi.hoisted(() => ({
  detachGithub: vi.fn(() => Promise.resolve(null)),
  unlinkSession: vi.fn(() => Promise.resolve(null)),
  editors: vi.fn(() => Promise.resolve([])),
  gitStatus: vi.fn(() => Promise.resolve({ branch: "main", ahead: 0, behind: 0, files: [] })),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      detachGithub: host.detachGithub,
      unlinkSession: host.unlinkSession,
      editors: host.editors,
      gitStatus: host.gitStatus,
    },
  };
});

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
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 12_400,
    costUsd: 0.42,
    context: { used: 50_000, size: 200_000 },
    native: false,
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
    turns: [],
    configErrors: [],
    attachedGithub: [],
    linkedSessions: [],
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
  host.detachGithub.mockClear();
  useSelection.setState({ threadId: null });
  useAppStore.setState({ threads: {}, details: {}, usage: [], harnesses: [], projects: [] });
  useShellLayout.setState({ split: null });
});

afterEach(() => {
  cleanup();
});

function draw() {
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
  it("draws only the actions and status with nothing selected", () => {
    draw();
    expect(screen.getByText("Actions")).toBeTruthy();
    expect(screen.getByText("Editor mode")).toBeTruthy();
    expect(screen.getByText("GitHub")).toBeTruthy();
    expect(screen.queryByText("Show shell")).toBeNull();
    expect(screen.queryByText("Subagents")).toBeNull();
    // No session: the context card still stands, and says so.
    expect(screen.getByText("Context")).toBeTruthy();
    expect(screen.getByText("no session")).toBeTruthy();
  });

  it("shows the status for the selected session", () => {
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
    expect(screen.queryByText("Outline")).toBeNull();
    expect(screen.getByText("25%")).toBeTruthy();
    expect(screen.getByText("50k of 200k tokens")).toBeTruthy();
    // The context reading is all the card keeps: no tokens, cost or auto-compact rows.
    expect(screen.queryByText("12.4k")).toBeNull();
    expect(screen.queryByText("$0.42")).toBeNull();
    expect(screen.queryByText("Auto-compact")).toBeNull();
  });

  it("shows subagents with harness icon, title, and live current step, and opens the subagent split pane", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: {
        t1: thread({ id: "t1", status: "working" }),
        "sub-1": thread({
          id: "sub-1",
          parentId: "t1",
          harness: "antigravity",
          title: "Inspect shell layout",
          status: "working",
          currentStep: "Read src/shell/Shell.tsx",
          createdAt: 10,
        }),
      },
      details: { t1: { entries: [], state: state() } },
    });
    draw();

    expect(screen.getByText("Subagents")).toBeTruthy();
    expect(screen.getByLabelText("Antigravity")).toBeTruthy();
    expect(screen.getByText("Inspect shell layout")).toBeTruthy();
    expect(screen.getByText("Read src/shell/Shell.tsx")).toBeTruthy();

    fireEvent.click(screen.getByText("Inspect shell layout"));
    expect(useShellLayout.getState().split).toEqual({
      kind: "subagent",
      threadId: "sub-1",
      toolCallId: null,
    });
  });

  it("shows projected native subagents identically to cross-harness subagents without duplicating the tool call", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: {
        t1: thread({ id: "t1", status: "working" }),
        "native-sub-1": thread({
          id: "native-sub-1",
          parentId: "t1",
          native: true,
          harness: "claude",
          title: "Explore codebase",
          status: "working",
          currentStep: "Grep subagent",
        }),
      },
      details: {
        t1: {
          entries: [
            {
              Tool: {
                id: "call-1",
                title: "Explore codebase",
                kind: "think",
                status: "Running",
                content: [],
                locations: [],
                subagent: "Explore",
                child_thread_id: "native-sub-1",
                background: false,
                details: {
                  command: null,
                  stdout: null,
                  stderr: null,
                  output: null,
                  elapsed_ms: null,
                  exit_code: null,
                  terminal_running: false,
                  end_line: null,
                  server: null,
                  request: null,
                  response: null,
                },
              },
            },
          ],
          state: state(),
        },
      },
    });
    draw();

    expect(screen.getAllByText("Explore codebase")).toHaveLength(1);
    expect(screen.getByText("Grep subagent")).toBeTruthy();

    fireEvent.click(screen.getByText("Explore codebase"));
    expect(useShellLayout.getState().split).toEqual({
      kind: "subagent",
      threadId: "native-sub-1",
      toolCallId: null,
    });
  });

  it("renders attached GitHub items, opens the GitHub split pane on click, and detaches on Ã—", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: { t1: thread({ id: "t1", cwd: "/work/app" }) },
      details: {
        t1: {
          entries: [],
          state: state({
            attachedGithub: [
              { pull: true, number: 183, title: "Fix settings model switch race", state: "merged" },
              { repo: "other/repo", pull: false, number: 42, title: "Upstream issue", state: "open" },
            ],
          }),
        },
      },
    });
    draw();

    expect(screen.getByText("#183")).toBeTruthy();
    expect(screen.getByText(/Fix settings model switch race/)).toBeTruthy();
    expect(screen.getByText("other/repo#42")).toBeTruthy();

    fireEvent.click(screen.getByText("#183"));
    expect(useShellLayout.getState().split).toEqual({
      kind: "github",
      cwd: "/work/app",
      item: { pull: true, number: 183 },
    });

    fireEvent.click(screen.getByLabelText("Detach #183"));
    expect(host.detachGithub).toHaveBeenCalledWith("t1", {
      pull: true,
      number: 183,
      title: "Fix settings model switch race",
      state: "merged",
    });
    expect(screen.queryByText("#183")).toBeNull();
  });

  it("renders linked sessions, switches on click, and unlinks on ×", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: {
        t1: thread({ id: "t1", title: "Current session" }),
        t2: thread({ id: "t2", title: "Related session", harness: "codex" }),
      },
      details: {
        t1: {
          entries: [],
          state: state({ linkedSessions: ["t2"] }),
        },
      },
    });
    draw();

    expect(screen.getByText("Related session")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Unlink Related session"));
    expect(host.unlinkSession).toHaveBeenCalledWith("t1", "t2");
    expect(screen.queryByText("Related session")).toBeNull();
  });
});
