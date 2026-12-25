import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { DEFAULT_LAYOUT, useShellLayout } from "@/shell/layout";
import { PaneLayout } from "@/shell/PaneLayout";
import { SessionList } from "./SessionList";
import "@/ui/theme.css";

/**
 * Dragging a session row lifts it in place: its width and its join to the conversation's sheet must stay put.
 */

const NOW = Date.now();

function thread(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    projectId: null,
    cwd: "/work/app",
    title: `Session ${id}`,
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: NOW,
    lastActivity: NOW - 60_000,
    lastVisitedAt: NOW,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    native: false,
    ...overrides,
  };
}

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

beforeEach(() => {
  useAppStore.setState({
    projects: [],
    threads: {
      one: thread("one", { position: 2 }),
      two: thread("two", { position: 1 }),
    },
  });
  useSelection.setState({ threadId: "one" });
  useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  useShellLayout.setState(DEFAULT_LAYOUT);
  useSelection.setState({ threadId: null });
  useAppStore.setState({ projects: [], threads: {} });
});

describe("dragging a session row", () => {
  it("keeps the row's width and its join to the sheet while it is lifted", async () => {
    const frame = document.createElement("div");
    Object.assign(frame.style, { display: "flex", width: "1200px", height: "820px" });
    document.body.replaceChildren(frame);
    render(<PaneLayout left={<SessionList />} main={<p>chat</p>} />, { container: frame });

    await expect.poll(() => document.getElementById("main")?.getBoundingClientRect().width).toBeGreaterThan(100);
    const group = document.querySelector<HTMLElement>('[data-session-group]')!;
    const row = group.querySelector<HTMLElement>('[data-session-id="one"]')!;
    const before = { width: group.getBoundingClientRect().width, right: row.getBoundingClientRect().right };
    const sheetLeft = document.getElementById("main")!.getBoundingClientRect().left;
    expect(Math.abs(sheetLeft - before.right)).toBeLessThan(0.5);

    fireEvent.pointerDown(group, {
      pointerId: 1,
      isPrimary: true,
      pointerType: "mouse",
      button: 0,
      buttons: 1,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: 100, clientY: 112 });
    fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: 100, clientY: 130 });

    await waitFor(() => expect(group.className).toContain("opacity-90"));
    expect(group.getBoundingClientRect().width).toBe(before.width);
    expect(Math.abs(row.getBoundingClientRect().right - sheetLeft)).toBeLessThan(0.5);
    expect(Math.abs(document.getElementById("main")!.getBoundingClientRect().left - sheetLeft)).toBeLessThan(0.5);

    fireEvent.pointerCancel(document, { pointerId: 1, isPrimary: true, pointerType: "mouse" });
  });
});
