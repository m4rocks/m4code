import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useNewSessionTarget } from "@/sessions/newSession";
import { useShellLayout } from "@/shell/layout";
import { TooltipProvider } from "@/ui/tooltip";

import { ContextPanelBody } from "./ContextPanelBody";

const host = vi.hoisted(() => ({
  detachGithub: vi.fn(() => Promise.resolve(null)),
  unlinkSession: vi.fn(() => Promise.resolve(null)),
  editors: vi.fn(() => Promise.resolve([])),
  gitStatus: vi.fn((_cwd: string, _hostId?: string | null) =>
    Promise.resolve({ branch: "main", upstream: "origin/main" as string | null, ahead: 0, behind: 0, files: [] }),
  ),
  generateCommitMessage: vi.fn((..._args: unknown[]) => Promise.resolve("")),
  commit: vi.fn((..._args: unknown[]) => Promise.resolve("")),
  pull: vi.fn((_cwd: string, _hostId?: string | null) => Promise.resolve("Already up to date.")),
  callForSession: vi.fn((method: string): Promise<unknown> =>
    Promise.resolve(method === "intelligence.session" ? { advisor: null } : null),
  ),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    callForSession: host.callForSession,
    api: {
      ...actual.api,
      detachGithub: host.detachGithub,
      unlinkSession: host.unlinkSession,
      editors: host.editors,
      gitStatus: host.gitStatus,
      pull: host.pull,
      commit: host.commit,
      generateCommitMessage: host.generateCommitMessage,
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
    closedAt: null,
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

function harnessInfo(overrides: Partial<HarnessInfo> = {}): HarnessInfo {
  return {
    harness: "claude",
    name: "Claude Code",
    enabled: true,
    problem: null,
    models: [],
    efforts: [],
    permissions: [],
    capabilities: [],
    steering: "active",
    steeringInterruptsTools: true,
    steeringAcceptsAttachments: true,
    commands: [],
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
  host.gitStatus.mockReset().mockResolvedValue({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0, files: [] });
  host.pull.mockReset().mockResolvedValue("Already up to date.");
  host.callForSession.mockReset().mockImplementation(async (method: string) =>
    method === "intelligence.session" ? { advisor: null } : null,
  );
  useSelection.setState({ threadId: null });
  useNewSessionTarget.setState({ hostId: null, projectId: null });
  useAppStore.setState({
    threads: {},
    details: {},
    usage: [],
    harnesses: [],
    projects: [],
    environments: {},
    primaryHostId: null,
    activeSessionHostId: null,
    threadHosts: {},
    projectHosts: {},
  });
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
  it("draws only the actions that need no session with nothing selected", () => {
    draw();
    expect(screen.getByRole("toolbar", { name: "Tools" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Editor" })).toBeTruthy();
    expect(screen.getByText("GitHub")).toBeTruthy();
    expect(screen.queryByText("Show shell")).toBeNull();
    expect(screen.queryByText("Subagents")).toBeNull();
    expect(screen.queryByText("Context")).toBeNull();
        expect(screen.queryByText("Changes")).toBeNull();
  });

  it("reads changes again once the host of a cached session is connected", async () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: { t1: thread({ cwd: "/work/cached" }) },
      details: { t1: { entries: [], state: state() } },
      environments: {},
      primaryHostId: "env-1",
      threadHosts: { t1: "env-1" },
    });
    host.gitStatus.mockRejectedValueOnce(new Error("cannot call git.status: the host is not connected"));
    host.gitStatus.mockResolvedValueOnce({
      branch: "main",
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      files: [{ path: "a.ts", status: " M", added: 1, removed: 0 }],
    } as never);
    draw();
    await waitFor(() => expect(host.gitStatus).toHaveBeenCalledWith("/work/cached", "env-1"));
    act(() => {
      useAppStore.setState({
        environments: { "env-1": { id: "env-1", name: "This computer", status: "open", isLocal: true } as never },
      });
    });
    await waitFor(() => expect(host.gitStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText("1 other change here")).toBeTruthy());
  });

  it("commits only this session's files when others changed the folder too", async () => {
    useSelection.setState({ threadId: "t1" });
    const edit = { Tool: { id: "e", title: "Edit", kind: "edit", status: "Done", content: [], locations: [["/work/shared/src/mine.ts", null]], subagent: null } };
    useAppStore.setState({ threads: { t1: thread({ cwd: "/work/shared" }) }, details: { t1: { entries: [edit as never], state: state() } } });
    const files = ["src/mine.ts", "src/theirs.ts"].map((path) => ({ path, status: " M", added: 1, removed: 0 }));
    host.gitStatus.mockResolvedValue({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0, files } as never);
    host.generateCommitMessage.mockResolvedValue("Mine");
    host.commit.mockResolvedValue("Committed");
    draw();
    await waitFor(() => expect(screen.getByText("Changed in this session")).toBeTruthy());
    expect(screen.queryByText("theirs.ts")).toBeNull();
    expect(screen.getByText("1 from outside this session")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Commit & Push" }));
    await waitFor(() => expect(host.commit).toHaveBeenCalledWith("/work/shared", "Mine", true, null, ["src/mine.ts"]));
    expect(host.generateCommitMessage).toHaveBeenCalledWith("/work/shared", null, ["src/mine.ts"]);
  });

  it("offers no commit of files only others changed", async () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({ threads: { t1: thread({ cwd: "/work/others" }) }, details: { t1: { entries: [], state: state() } } });
    host.gitStatus.mockResolvedValue({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0, files: [{ path: "a.ts", status: " M", added: 1, removed: 0 }] } as never);
    draw();
    await waitFor(() => expect(screen.getByText("1 other change here")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Commit/ })).toBeNull();
  });

  it.each([["feature", true], ["main", false]])("offers a pull request for %s once it is pushed: %s", async (branch, offered) => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({ threads: { t1: thread({ cwd: `/work/${branch}-pushed` }) }, details: { t1: { entries: [], state: state() } } });
    host.gitStatus.mockResolvedValue({ branch, upstream: `origin/${branch}`, ahead: 0, behind: 0, files: [] });
    draw();
    await waitFor(() => expect(screen.getByText(offered ? "Everything is pushed" : "Nothing to commit or push")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Create pull request" }) !== null).toBe(offered);
  });

  it("lists the first changed files and counts the rest", async () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({ threads: { t1: thread({ cwd: "/work/changed" }) }, details: { t1: { entries: Array.from({ length: 8 }, (_, at) => ({ Tool: { id: `${at}`, title: "", kind: "edit", status: "Done", content: [], locations: [[`src/f${at}.ts`, null]], subagent: null } })) as never, state: state() } } });
    const files = Array.from({ length: 8 }, (_, at) => ({ path: `src/f${at}.ts`, status: " M", added: at, removed: 0 }));
    host.gitStatus.mockResolvedValue({ branch: "main", upstream: "origin/main", ahead: 0, behind: 2, files } as never);
    draw();
    await waitFor(() => expect(screen.getByText("f0.ts")).toBeTruthy());
    expect(screen.queryByText("f6.ts")).toBeNull();
    expect(screen.getByText("and 2 more")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pull" }).textContent).toBe("2");
  });

  it("shows the status for the selected session", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      settings: { auto_compact_k: 125 },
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
    expect(screen.getByText("compacts at 125k")).toBeTruthy();
    // The context reading is all the card keeps: no tokens, cost or auto-compact rows.
    expect(screen.queryByText("12.4k")).toBeNull();
    expect(screen.queryByText("$0.42")).toBeNull();
    expect(screen.queryByText("Auto-compact")).toBeNull();
  });

  it("checks the advisor's inherited model in place instead of adding a row for it", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      settings: { advisor_model: { harness: "claude", id: "astra" } },
      threads: { t1: thread() },
      harnesses: [harnessInfo({ models: [{ id: "astra", name: "6.3 Astra" }, { id: "fast", name: "Fast" }] })],
      details: { t1: { entries: [], state: state() } },
    });
    draw();

    const chip = screen.getByRole("button", { name: "Advisor model" });
    expect(chip.textContent).toContain("6.3 Astra");
    expect(within(chip).getByLabelText("Claude Code")).toBeTruthy();

    fireEvent.click(chip);

    const options = screen.getAllByRole("option");
    expect(options.some((option) => /Settings default|Automatic/.test(option.textContent ?? ""))).toBe(false);
    expect(options[0].textContent).toContain("6.3 Astra");
    // The favorite star, plus the mark the checked row draws.
    expect(options[0].querySelectorAll("svg")).toHaveLength(2);
    expect(options[1].querySelectorAll("svg")).toHaveLength(1);
  });

  it("names the Settings default back only once the session runs something else", async () => {
    useSelection.setState({ threadId: "t1" });
    host.callForSession.mockImplementation(async (method: string) =>
      method === "intelligence.session" ? { advisor: { harness: "claude", id: "fast" } } : null,
    );
    useAppStore.setState({
      settings: { advisor_model: { harness: "claude", id: "astra" } },
      threads: { t1: thread() },
      harnesses: [harnessInfo({ models: [{ id: "astra", name: "6.3 Astra" }, { id: "fast", name: "Fast" }] })],
      details: { t1: { entries: [], state: state() } },
    });
    draw();

    await waitFor(() => expect(screen.getByRole("button", { name: "Advisor model" }).textContent).toContain("Fast"));

    fireEvent.click(screen.getByRole("button", { name: "Advisor model" }));

    const options = screen.getAllByRole("option");
    expect(options[0].textContent).toContain("Settings default");
    expect(options[0].textContent).toContain("6.3 Astra");
    expect(within(options[0]).getByLabelText("Claude Code")).toBeTruthy();
    // Its logo alone: no star to favorite it and no mark, since only the model the session runs is checked.
    expect(options[0].querySelectorAll("svg")).toHaveLength(1);
    expect(options[1].textContent).toContain("6.3 Astra");
    expect(options[1].querySelectorAll("svg")).toHaveLength(1);
    expect(options[2].textContent).toContain("Fast");
    expect(options[2].querySelectorAll("svg")).toHaveLength(2);
  });

  it("leaves the advisor list alone when the session's own choice is the Settings default", async () => {
    useSelection.setState({ threadId: "t1" });
    host.callForSession.mockImplementation(async (method: string) =>
      method === "intelligence.session" ? { advisor: { harness: "claude", id: "astra" } } : null,
    );
    useAppStore.setState({
      settings: { advisor_model: { harness: "claude", id: "astra" } },
      threads: { t1: thread() },
      harnesses: [harnessInfo({ models: [{ id: "astra", name: "6.3 Astra" }, { id: "fast", name: "Fast" }] })],
      details: { t1: { entries: [], state: state() } },
    });
    draw();

    await waitFor(() => expect(screen.getByRole("button", { name: "Advisor model" }).textContent).toContain("6.3 Astra"));

    fireEvent.click(screen.getByRole("button", { name: "Advisor model" }));

    const options = screen.getAllByRole("option");
    expect(options.some((option) => /Settings default|Automatic/.test(option.textContent ?? ""))).toBe(false);
    expect(options[0].textContent).toContain("6.3 Astra");
    expect(options[0].querySelectorAll("svg")).toHaveLength(2);
  });

  it("offers a reviewer only on a host that has completion review, and follows the setting until told otherwise", async () => {
    useSelection.setState({ threadId: "t1" });
    let session: Record<string, unknown> = { advisor: null };
    host.callForSession.mockImplementation(async (method: string) => (method === "intelligence.session" ? session : null));
    useAppStore.setState({
      settings: { review_model: "none" },
      threads: { t1: thread() },
      harnesses: [harnessInfo({ models: [{ id: "astra", name: "6.3 Astra" }] })],
      details: { t1: { entries: [], state: state() } },
    });
    const old = draw();
    await waitFor(() => expect(host.callForSession).toHaveBeenCalledWith("intelligence.session", { id: "t1" }));
    expect(screen.queryByRole("button", { name: "Completion reviewer" })).toBeNull();
    old.unmount();

    session = { advisor: null, review: null };
    draw();
    const chip = await screen.findByRole("button", { name: "Completion reviewer" });
    expect(chip.textContent).toContain("None");
    const pick = (name: RegExp | string) => {
      if (screen.queryAllByRole("option").length === 0) fireEvent.click(chip);
      fireEvent.click(screen.getByRole("option", { name }));
    };
    const saved = (model: unknown) => expect(host.callForSession).toHaveBeenLastCalledWith("intelligence.advisor", { id: "t1", model, role: "review" });
    pick("Automatic");
    saved("auto");
    await waitFor(() => expect(chip.textContent).toContain("Automatic"));
    pick(/6\.3 Astra/);
    saved({ harness: "claude", id: "astra" });
    // Back to what Settings says leaves no override behind.
    pick("None");
    saved(null);
  });

  it("shows the reviewer the setting chose, and can turn it off for the session", async () => {
    useSelection.setState({ threadId: "t1" });
    host.callForSession.mockImplementation(async (method: string) => (method === "intelligence.session" ? { advisor: null, review: null } : null));
    useAppStore.setState({
      settings: { review_model: { harness: "claude", id: "astra" } },
      threads: { t1: thread() },
      harnesses: [harnessInfo({ models: [{ id: "astra", name: "6.3 Astra" }] })],
      details: { t1: { entries: [], state: state() } },
    });
    draw();
    const chip = await screen.findByRole("button", { name: "Completion reviewer" });
    expect(chip.textContent).toContain("6.3 Astra");
    fireEvent.click(chip);
    fireEvent.click(screen.getByRole("option", { name: "None" }));
    expect(host.callForSession).toHaveBeenLastCalledWith("intelligence.advisor", { id: "t1", model: "none", role: "review" });
    await waitFor(() => expect(chip.textContent).toContain("None"));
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

  it("folds non-working subagents (done, closed, limited, failed, stopped) under Done while keeping running and waiting visible", () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: {
        t1: thread({ id: "t1", status: "working" }),
        "sub-run": thread({
          id: "sub-run",
          parentId: "t1",
          title: "Still working",
          status: "working",
          currentStep: "Editing Shell.tsx",
          createdAt: 10,
        }),
        "sub-wait": thread({
          id: "sub-wait",
          parentId: "t1",
          title: "Needs approval",
          status: "needsYou",
          createdAt: 15,
        }),
        "sub-done": thread({
          id: "sub-done",
          parentId: "t1",
          title: "Finished task",
          status: "idle",
          createdAt: 20,
        }),
        "sub-dormant": thread({
          id: "sub-dormant",
          parentId: "t1",
          title: "Dormant finished task",
          status: "stopped",
          statusReason: null,
          createdAt: 25,
        }),
        "sub-limited": thread({
          id: "sub-limited",
          parentId: "t1",
          harness: "codex",
          title: "Hit usage limit",
          status: "limited",
          statusReason: "You've hit your usage limit.",
          createdAt: 30,
        }),
        "sub-failed": thread({
          id: "sub-failed",
          parentId: "t1",
          title: "Errored task",
          status: "failed",
          statusReason: "Timed out",
          createdAt: 35,
        }),
        "sub-stopped": thread({
          id: "sub-stopped",
          parentId: "t1",
          title: "Interrupted task",
          status: "stopped",
          statusReason: "Stopped",
          createdAt: 40,
        }),
      },
      details: { t1: { entries: [], state: state() } },
    });
    draw();

    expect(screen.getByText("Still working")).toBeTruthy();
    expect(screen.getByText("Needs approval")).toBeTruthy();
    expect(screen.getByLabelText("Needs input").className).toContain("block");
    expect(screen.queryByText("Finished task")).toBeNull();
    expect(screen.queryByText("Dormant finished task")).toBeNull();
    expect(screen.queryByText("Hit usage limit")).toBeNull();
    expect(screen.queryByText("Errored task")).toBeNull();
    expect(screen.queryByText("Interrupted task")).toBeNull();
    const toggle = screen.getByRole("button", { name: /Done/ });
    expect(toggle.textContent).toContain("5");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Finished task")).toBeTruthy();
    expect(screen.getByText("Dormant finished task")).toBeTruthy();
    expect(screen.getByText("Hit usage limit")).toBeTruthy();
    expect(screen.getByText("Errored task")).toBeTruthy();
    expect(screen.getByText("Interrupted task")).toBeTruthy();
    // Stopped without a stop reason displays as Completed, not Stopped.
    expect(screen.getAllByText("Completed")).toHaveLength(2);
    expect(screen.getAllByText("Stopped")).toHaveLength(1);
    // The stopped row renders an SVG icon instead of a collapsed inline span border.
    const stoppedButton = screen.getByText("Interrupted task").closest("button")!;
    expect(stoppedButton.querySelectorAll("svg").length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByText("Finished task"));
    expect(useShellLayout.getState().split).toEqual({
      kind: "subagent",
      threadId: "sub-done",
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

  it("keeps Pull and Push visible for the selected new-session host and project when another host has newer threads", async () => {
    const macProject = { id: "p-mac", name: "m4code", path: "/Users/dev/m4code", branch: null, remote: null, trusted: true, addedAt: 1 };
    const winProject = { id: "p-win", name: "m4code-win", path: "C:\\dev\\m4code", branch: null, remote: null, trusted: true, addedAt: 2 };
    const macThread = thread({ id: "t-mac", projectId: "p-mac", cwd: macProject.path, lastActivity: 10 });
    const winThread = thread({ id: "t-win", projectId: "p-win", cwd: winProject.path, lastActivity: 999 });

    host.gitStatus.mockImplementation(async (cwd, hostId) => {
      if (hostId === "mac" && cwd === macProject.path) {
        return { branch: "main", upstream: "origin/main", ahead: 1, behind: 0, files: [] };
      }
      throw new Error(`folder not found on ${String(hostId)}: ${cwd}`);
    });

    useAppStore.setState({
      primaryHostId: "mac",
      activeSessionHostId: "win",
      projects: [macProject, winProject],
      projectHosts: { "p-mac": "mac", "p-win": "win" },
      threads: { "t-mac": macThread, "t-win": winThread },
      threadHosts: { "t-mac": "mac", "t-win": "win" },
      environments: {
        mac: {
          id: "mac",
          name: "Mac",
          url: "",
          address: null,
          isLocal: true,
          status: "open",
          welcome: null,
          projects: [macProject],
          threads: { "t-mac": macThread },
          harnesses: [],
          usage: [],
          settings: null,
          peers: [],
        },
        win: {
          id: "win",
          name: "Windows",
          url: "",
          address: null,
          isLocal: false,
          status: "open",
          welcome: null,
          projects: [winProject],
          threads: { "t-win": winThread },
          harnesses: [],
          usage: [],
          settings: null,
          peers: [],
        },
      },
    });

    draw();

    await waitFor(() => expect(host.gitStatus).toHaveBeenCalledWith(macProject.path, "mac"));
    expect(screen.getByRole("button", { name: "Push" })).toBeTruthy();
    const pullBtn = screen.getByRole("button", { name: "Pull" });
    expect((pullBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(pullBtn);
    await waitFor(() => expect(host.pull).toHaveBeenCalledWith(macProject.path, "mac"));
  });

  it("offers to publish a clean branch with no upstream, which the host can publish", async () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: { t1: thread({ cwd: "/work/unpublished" }) },
      details: { t1: { entries: [], state: state() } },
    });
    // No upstream: `ahead` counts nothing, but the branch can still hold commits origin has never seen.
    host.gitStatus.mockResolvedValue({ branch: "feature", upstream: null, ahead: 0, behind: 0, files: [] });
    draw();

    await waitFor(() => expect(host.gitStatus).toHaveBeenCalledWith("/work/unpublished", null));
    const button = screen.getByRole("button", { name: "Publish branch" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/nothing to commit or push/i)).toBeNull();
  });

  it("still shows nothing to push on a clean tracked branch that is not ahead", async () => {
    useSelection.setState({ threadId: "t1" });
    useAppStore.setState({
      threads: { t1: thread({ cwd: "/work/tracked" }) },
      details: { t1: { entries: [], state: state() } },
    });
    host.gitStatus.mockResolvedValue({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0, files: [] });
    draw();

    await waitFor(() => expect(screen.getByText(/nothing to commit or push/i)).toBeTruthy());
    const button = screen.getByRole("button", { name: /Commit & Push/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});
