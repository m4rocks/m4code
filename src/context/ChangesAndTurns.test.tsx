import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { useEditor } from "@/editor/editorStore";
import type { GitStatus } from "@/protocol/GitStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useShellLayout } from "@/shell/layout";
import { TooltipProvider } from "@/ui/tooltip";

import { ChangesSection } from "./ChangesSection";
import { TurnsSection } from "./TurnsSection";

/**
 * The two sections that talk to the host: the working tree (with its commit box) and the turns (with the rewind
 * that has to be confirmed). The host is a fake here, so the assertions are about what the panel asks for.
 */

const host = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  usageSpend: vi.fn(),
  branches: vi.fn(),
  switchBranch: vi.fn(),
  generateCommitMessage: vi.fn(),
  commit: vi.fn(),
  push: vi.fn(),
  createPr: vi.fn(),
  rewindThread: vi.fn(),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      gitStatus: host.gitStatus,
      usageSpend: host.usageSpend,
      branches: host.branches,
      switchBranch: host.switchBranch,
      generateCommitMessage: host.generateCommitMessage,
      commit: host.commit,
      push: host.push,
      createPr: host.createPr,
      rewindThread: host.rewindThread,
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

function gitStatus(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "main",
    upstream: "origin/main",
    ahead: 1,
    behind: 0,
    files: [
      { path: "src/a.ts", status: " M", added: 3, removed: 1 },
      { path: "src/deep/b.ts", status: " M", added: 1, removed: 0 },
      { path: "README.md", status: "??", added: 0, removed: 0 },
    ],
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
  vi.stubGlobal("PointerEvent", class extends MouseEvent {});
  Element.prototype.scrollIntoView = () => undefined;
});

beforeEach(() => {
  vi.clearAllMocks();
  host.gitStatus.mockResolvedValue(gitStatus());
  host.usageSpend.mockResolvedValue([]);
  host.rewindThread.mockResolvedValue(null);
  host.commit.mockResolvedValue("Committed 2 files");
  useEditor.setState({ tabs: [], active: 0 });
  useShellLayout.setState({ editorOpen: false });
  useSelection.setState({ threadId: "t1" });
});

afterEach(() => {
  cleanup();
});

function draw(node: React.ReactNode) {
  return render(<TooltipProvider>{node}</TooltipProvider>);
}

describe("ChangesSection", () => {
  it("draws the working tree with its folders and totals", async () => {
    draw(<ChangesSection thread={thread()} threadStatus="idle" />);
    expect(await screen.findByText("3 files")).toBeTruthy();
    expect(screen.getByText("src")).toBeTruthy();
    expect(screen.getByText("a.ts")).toBeTruthy();
    expect(screen.getByText("README.md")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    expect(host.gitStatus).toHaveBeenCalledWith("/work/app");
  });

  it("opens a changed file as a diff in the editor", async () => {
    draw(<ChangesSection thread={thread()} threadStatus="idle" />);
    fireEvent.click(await screen.findByText("README.md"));
    expect(useEditor.getState().tabs).toEqual([{ kind: "diff", cwd: "/work/app", path: "README.md" }]);
    expect(useShellLayout.getState().editorOpen).toBe(true);
  });

  it("collapses a folder and hides what is inside it", async () => {
    draw(<ChangesSection thread={thread()} threadStatus="idle" />);
    fireEvent.click(await screen.findByText("src"));
    expect(screen.queryByText("a.ts")).toBeNull();
    expect(screen.getByText("README.md")).toBeTruthy();
  });

  it("says the tree is clean when nothing changed", async () => {
    host.gitStatus.mockResolvedValue(gitStatus({ files: [] }));
    draw(<ChangesSection thread={thread()} threadStatus="idle" />);
    expect(await screen.findByText("Nothing changed since the last commit.")).toBeTruthy();
  });

  it("commits what the message field holds", async () => {
    draw(<ChangesSection thread={thread()} threadStatus="idle" />);
    const commitButton = await screen.findByRole("button", { name: /^Commit$/ });
    expect((commitButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "Fix the panel" } });
    fireEvent.click(screen.getByRole("button", { name: /^Commit$/ }));
    await waitFor(() => {
      expect(host.commit).toHaveBeenCalledWith("/work/app", "Fix the panel", false);
    });
  });

  it("writes the commit message when asked to generate one", async () => {
    host.generateCommitMessage.mockResolvedValue("Generated message");
    draw(<ChangesSection thread={thread()} threadStatus="idle" />);
    fireEvent.click(await screen.findByRole("button", { name: "Generate commit message" }));
    await waitFor(() => {
      expect((screen.getByLabelText("Commit message") as HTMLInputElement).value).toBe("Generated message");
    });
  });

  it("reads the branch list when the switcher opens", async () => {
    host.branches.mockResolvedValue({ current: "main", local: ["main", "feature/panel"] });
    draw(<ChangesSection thread={thread()} threadStatus="idle" />);
    fireEvent.click(await screen.findByRole("button", { name: /Branch main/ }));
    expect(await screen.findByText("feature/panel")).toBeTruthy();
    expect(host.branches).toHaveBeenCalledWith("/work/app");
  });
});

describe("TurnsSection", () => {
  const checkpoints = [
    { ordinal: 0, gitRef: "refs/checkpoint/0", entryIndex: 0, createdAt: 1, prompt: "First prompt" },
    { ordinal: 1, gitRef: "refs/checkpoint/1", entryIndex: 4, createdAt: 2, prompt: "Second prompt\nwith detail" },
  ];

  it("lists the turns newest first", () => {
    draw(<TurnsSection threadId="t1" checkpoints={checkpoints} />);
    const prompts = screen.getAllByText(/prompt$/).map((node) => node.textContent);
    expect(prompts).toEqual(["Second prompt", "First prompt"]);
  });

  it("opens a turn's changes in the editor", () => {
    draw(<TurnsSection threadId="t1" checkpoints={checkpoints} />);
    fireEvent.click(screen.getAllByRole("button", { name: "View the changes from this turn" })[0]!);
    expect(useEditor.getState().tabs).toEqual([{ kind: "checkpoint", threadId: "t1", ordinal: 1 }]);
    expect(useShellLayout.getState().editorOpen).toBe(true);
  });

  it("hands the reader to the turn to go back to", () => {
    draw(<TurnsSection threadId="t1" checkpoints={checkpoints} />);
    fireEvent.click(screen.getAllByRole("button", { name: "View the changes from this turn" })[1]!);
    expect(useEditor.getState().tabs.at(-1)).toEqual({ kind: "checkpoint", threadId: "t1", ordinal: 0 });
  });

  it("asks before rewinding, and restores files unless told not to", async () => {
    draw(<TurnsSection threadId="t1" checkpoints={checkpoints} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Rewind to here" })[0]!);
    expect(await screen.findByText("Rewind to before turn 2?")).toBeTruthy();
    // The dialog has to say that the conversation loses the turn's messages whatever the checkbox says.
    expect(
      screen.getByText("Rewind to before this turn: the messages after it are removed."),
    ).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Also restore the files to how they were"));
    fireEvent.click(screen.getByRole("button", { name: /^Rewind$/ }));
    await waitFor(() => {
      expect(host.rewindThread).toHaveBeenCalledWith("t1", 1, false);
    });
  });

  it("has nothing to draw without checkpoints", () => {
    const { container } = draw(<TurnsSection threadId="t1" checkpoints={[]} />);
    expect(container.textContent).toBe("");
  });
});
