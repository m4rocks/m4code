import { describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { liveStepFromEntries, subagentCurrentStep, subagentsForThread } from "./subagent.logic";

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "t1",
    projectId: null,
    cwd: "/work/app",
    title: "Parent",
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
    position: null,
    ...overrides,
  };
}

describe("liveStepFromEntries", () => {
  it("picks the active running tool call stripped of cwd, else thought, else last tool in turn", () => {
    const runningEntries: Entry[] = [
      { User: "check files" },
      {
        Tool: {
          id: "c1",
          title: "Read /work/app/src/shell/Shell.tsx",
          kind: "read",
          status: "Running",
          content: [],
          locations: [],
          subagent: null,
        },
      },
    ];
    expect(liveStepFromEntries(runningEntries, "/work/app")).toBe("Read src/shell/Shell.tsx");

    const thinkingEntries: Entry[] = [{ User: "check files" }, { Thought: "Comparing layouts" }];
    expect(liveStepFromEntries(thinkingEntries, "/work/app")).toBe("Thinking…");
  });
});

describe("subagentsForThread", () => {
  it("lists child subagents oldest first (excluding side chats) and native subagent tool calls", () => {
    const parent = thread({ id: "p1", status: "working", harness: "claude" });
    const older = thread({
      id: "sub-1",
      parentId: "p1",
      harness: "antigravity",
      title: "Research layout",
      status: "working",
      currentStep: "Read src/shell/PaneLayout.tsx",
      createdAt: 10,
    });
    const newer = thread({
      id: "sub-2",
      parentId: "p1",
      harness: "codex",
      title: "Write tests",
      status: "idle",
      createdAt: 20,
    });
    const side = thread({
      id: "side-1",
      parentId: "p1",
      side: true,
      title: "Side chat",
      createdAt: 15,
    });

    const items = subagentsForThread(
      "p1",
      { p1: parent, "sub-1": older, "sub-2": newer, "side-1": side },
      {
        p1: {
          entries: [
            {
              Tool: {
                id: "native-1",
                title: "Explore codebase",
                kind: "other",
                status: "Running",
                content: [],
                locations: [],
                subagent: "Explore",
              },
            },
          ],
          state: null,
        },
      },
    );

    expect(items).toEqual([
      {
        key: "session:sub-1",
        threadId: "sub-1",
        toolCallId: null,
        harness: "antigravity",
        title: "Research layout",
        phase: "running",
        currentStep: "Read src/shell/PaneLayout.tsx",
        model: null,
      },
      {
        key: "session:sub-2",
        threadId: "sub-2",
        toolCallId: null,
        harness: "codex",
        title: "Write tests",
        phase: "done",
        currentStep: "Completed",
        model: null,
      },
      {
        key: "native:native-1",
        threadId: "p1",
        toolCallId: "native-1",
        harness: "claude",
        title: "Explore codebase",
        phase: "running",
        currentStep: "Explore codebase",
        model: null,
      },
    ]);
  });

  it("prefers live entries over ThreadSummary.currentStep when details are loaded", () => {
    const child = thread({
      id: "sub-1",
      parentId: "p1",
      status: "working",
      currentStep: "Old step",
    });
    expect(
      subagentCurrentStep(child, {
        entries: [
          { User: "go" },
          {
            Tool: {
              id: "t1",
              title: "Edit /work/app/src/App.tsx",
              kind: "edit",
              status: "Running",
              content: [],
              locations: [],
              subagent: null,
            },
          },
        ],
        state: null,
      }),
    ).toBe("Edit src/App.tsx");
  });
});
