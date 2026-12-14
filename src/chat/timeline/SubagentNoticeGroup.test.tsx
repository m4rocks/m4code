import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ToolCall } from "@/protocol/ToolCall";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { SubagentNoticeGroup } from "./SubagentNoticeGroup";

function mkThread(overrides: Partial<ThreadSummary> & { id: string; title: string }): ThreadSummary {
  return {
    projectId: null,
    cwd: "/repo",
    harness: "opencode",
    model: "deepseek-free",
    effort: null,
    permission: null,
    status: "working",
    statusReason: null,
    createdAt: 10_000,
    lastActivity: 11_000,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    parentId: "parent",
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    position: null,
    native: false,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  useShellLayout.setState({ split: null });
  useAppStore.setState({ threads: {}, details: {} });
});

describe("SubagentNoticeGroup", () => {
  it("opens the subagent split pane when clicking a spawned running subagent (single or grouped)", () => {
    const parentEntries: Entry[] = [
      { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null } },
      {
        Tool: {
          id: "sp1",
          title: "m4code_spawn_subagent",
          kind: "other",
          status: "Done",
          content: [],
          locations: [],
          subagent: null,
          details: { request: '{"harness":"opencode"}', response: "Started subagent sub-1 on OpenCode. Its report arrives automatically when its turn ends." },
        } as unknown as ToolCall,
      },
      {
        Tool: {
          id: "sp2",
          title: "m4code_spawn_subagent",
          kind: "other",
          status: "Done",
          content: [],
          locations: [],
          subagent: null,
          details: { request: '{"harness":"opencode"}', response: "Started subagent sub-2 on OpenCode. Its report arrives automatically when its turn ends." },
        } as unknown as ToolCall,
      },
      { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null } },
    ];

    useAppStore.setState({
      threads: {
        parent: mkThread({ id: "parent", title: "Parent", parentId: null, harness: "claude", status: "idle" }),
        "sub-1": mkThread({ id: "sub-1", title: "DeepSeek auth audit", currentStep: "Reading auth.rs" }),
        "sub-2": mkThread({ id: "sub-2", title: "DeepSeek CSS check", currentStep: "Reading theme.css" }),
      },
      details: {
        parent: { entries: parentEntries, entryTimestamps: [10_000, 10_000, 10_500, 10_500], entryOrigins: [], state: null },
      },
    });

    // Multi-subagent group: clicking the second running subagent opens its split pane.
    const { rerender } = render(
      <SubagentNoticeGroup
        threadId="parent"
        group={{
          key: "subagents-0",
          foldKey: "subagents:0",
          notices: [
            { kind: "notice", key: "notice-0", index: 0, text: "Spawned subagent New session (OpenCode).", error: false, event: null, timestamp: 10_000 },
            { kind: "notice", key: "notice-3", index: 3, text: "Spawned subagent New session (OpenCode).", error: false, event: null, timestamp: 10_500 },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inspect subagent DeepSeek CSS check" }));
    expect(useShellLayout.getState().split).toEqual({ kind: "subagent", threadId: "sub-2", toolCallId: null });

    // Standalone single spawned subagent with direct threadId: clicking opens its split pane.
    useShellLayout.setState({ split: null });
    rerender(
      <SubagentNoticeGroup
        threadId="parent"
        group={{
          key: "subagents-0",
          foldKey: "subagents:0",
          notices: [
            { kind: "notice", key: "notice-0", index: 0, text: "Spawned subagent New session (OpenCode).", error: false, event: null, threadId: "sub-1", timestamp: 10_000 },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inspect subagent DeepSeek auth audit" }));
    expect(useShellLayout.getState().split).toEqual({ kind: "subagent", threadId: "sub-1", toolCallId: null });
  });
});
