import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useSessionChanges } from "@/runtime/sessionChanges";
import { useAppStore } from "@/runtime/store";

import { TopBar, type TopBarProps } from "./TopBar";

/**
 * The bar above the panels: the open session's title, and how a title still being written is drawn — the same
 * skeleton the list's rows draw, for a regeneration and for the provisional title alike.
 */

const thread: ThreadSummary = {
  id: "t1",
  projectId: "p1",
  cwd: "/work/app",
  title: "Session one",
  harness: "claude",
  model: null,
  effort: null,
  permission: null,
  status: "idle",
  statusReason: null,
  createdAt: 1,
  lastActivity: 2,
  lastVisitedAt: 2,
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
};

function bar(overrides: Partial<TopBarProps> = {}) {
  return render(
    <TopBar
      narrow={false}
      windowButtons={false}
      leftRail={false}
      onOpenLeft={vi.fn()}
      onOpenRight={vi.fn()}
      mobilePane={null}
      onClosePane={vi.fn()}
      {...overrides}
    />,
  );
}

beforeEach(() => {
  useSelection.setState({ threadId: null });
  useAppStore.setState({ threads: {} });
  useSessionChanges.setState({ changing: {} });
});
afterEach(cleanup);

it("draws a title still being generated as a skeleton, not shimmering text", () => {
  useAppStore.setState({ threads: { t1: { ...thread, titlePending: true } } });
  useSelection.setState({ threadId: "t1" });
  const { container } = bar();
  const title = screen.getByText("Session one");
  expect(title.className).toContain("skeleton");
  expect(title.className).not.toContain("shimmer");
  expect(title.className).not.toContain("text-muted-foreground");
  expect(container.querySelector(".shimmer")).toBeNull();
});

it("draws the title as a skeleton while a regeneration is in flight", () => {
  useAppStore.setState({ threads: { t1: thread } });
  useSelection.setState({ threadId: "t1" });
  useSessionChanges.setState({ changing: { t1: ["title"] as const } });
  bar();
  expect(screen.getByText("Session one").className).toContain("skeleton");
});

it("clears the skeleton once the title has arrived", () => {
  useAppStore.setState({ threads: { t1: { ...thread, titlePending: true } } });
  useSelection.setState({ threadId: "t1" });
  const first = bar();
  expect(screen.getByText("Session one").className).toContain("skeleton");
  first.unmount();
  useAppStore.setState({ threads: { t1: thread } });
  bar();
  expect(screen.getByText("Session one").className).not.toContain("skeleton");
});

it("leaves the terminal pane's own label unskeletoned", () => {
  useAppStore.setState({ threads: { t1: { ...thread, titlePending: true } } });
  useSelection.setState({ threadId: "t1" });
  bar({ mobilePane: "terminal" });
  expect(screen.getByText("Terminal").className).not.toContain("skeleton");
});

it("shows no skeleton with no session open", () => {
  const { container } = bar({ narrow: true });
  expect(screen.getByText("New session").className).not.toContain("skeleton");
  expect(container.querySelector(".skeleton")).toBeNull();
});
