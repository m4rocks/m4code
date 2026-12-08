import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { ChatHeader } from "./ChatHeader";

/** The header's overflow menu carries the two session actions that have no button of their own. */

const host = vi.hoisted(() => ({
  compactThread: vi.fn(() => Promise.resolve(null)),
  stopThread: vi.fn(() => Promise.resolve(null)),
  interruptThread: vi.fn(() => Promise.resolve(null)),
  renameThread: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      compactThread: host.compactThread,
      stopThread: host.stopThread,
      interruptThread: host.interruptThread,
      renameThread: host.renameThread,
    },
  };
});

function thread(): ThreadSummary {
  return {
    id: "t1",
    projectId: null,
    cwd: "/work/app",
    title: "Fix the parser",
    harness: "claude",
    model: "opus",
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
  };
}

beforeEach(() => {
  host.compactThread.mockClear();
  host.stopThread.mockClear();
  useAppStore.setState({ threads: { t1: thread() }, harnesses: [] });
  useShellLayout.setState({ rightOpen: false });
});

afterEach(cleanup);

async function openMenu() {
  const trigger = screen.getByRole("button", { name: "More session actions" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.pointerUp(trigger, { button: 0 });
  fireEvent.click(trigger);
  return screen.findByRole("menuitem", { name: "Compact conversation" });
}

describe("ChatHeader", () => {
  it("compacts the conversation from the overflow menu", async () => {
    render(<ChatHeader threadId="t1" />);
    fireEvent.click(await openMenu());

    await waitFor(() => expect(host.compactThread).toHaveBeenCalledWith("t1"));
  });

  it("stops the agent from the overflow menu", async () => {
    render(<ChatHeader threadId="t1" />);
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop agent" }));

    await waitFor(() => expect(host.stopThread).toHaveBeenCalledWith("t1"));
  });
});
