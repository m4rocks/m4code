import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { SessionRow } from "./SessionRow";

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

function row(renaming: boolean) {
  render(
    <SessionRow
      thread={thread}
      renaming={renaming}
      projectName="app"
      hostName={null}
      hostId={null}
      hostAway={null}
      onEndRename={vi.fn()}
    />,
  );
}

beforeEach(() => useSelection.setState({ threadId: null }));
afterEach(cleanup);

it("marks a pinned session with an icon and in its accessible name, and an unpinned one with neither", () => {
  const props = { renaming: false, projectName: "app", hostName: null, hostId: null, hostAway: null, onEndRename: vi.fn() };
  const pinned = render(<SessionRow {...props} thread={{ ...thread, pinnedAt: 1 }} />);
  expect(screen.getByRole("button", { name: /^Session one, idle, Claude Code, pinned,/ })).toBeTruthy();
  expect(pinned.container.querySelector("svg.lucide-pin")).not.toBeNull();
  pinned.unmount();

  const unpinned = render(<SessionRow {...props} thread={thread} />);
  expect(screen.getByRole("button", { name: /^Session one, idle, Claude Code,/ }).getAttribute("aria-label")).not.toContain("pinned");
  expect(unpinned.container.querySelector("svg.lucide-pin")).toBeNull();
});

// `fireEvent` answers false when a handler prevented the key, which is what keeps the browser from typing a space or
// pressing a button.
it("leaves a space typed into the name being edited to the name", () => {
  row(true);
  expect(fireEvent.keyDown(screen.getByRole("textbox"), { key: " " })).toBe(true);
  expect(useSelection.getState().threadId).toBeNull();
});

it("leaves Enter on one of its actions to the action", () => {
  row(false);
  expect(fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), { key: "Enter" })).toBe(true);
  expect(useSelection.getState().threadId).toBeNull();
});

it("opens the session on Enter on the row itself", () => {
  row(false);
  fireEvent.keyDown(screen.getByRole("button", { name: /^Session one,/ }), { key: "Enter" });
  expect(useSelection.getState().threadId).toBe("t1");
});

it("shows the last-opened session unread on a phone, where the list covers it", () => {
  useSelection.setState({ threadId: "t1" });
  const unread = { ...thread, lastActivity: 5, lastVisitedAt: 2 };
  const shared = { thread: unread, renaming: false, projectName: "app", hostName: null, hostId: null, hostAway: null, onEndRename: vi.fn() };
  const { container, unmount } = render(<SessionRow {...shared} onSelect={vi.fn()} />);
  expect(container.innerHTML).toMatch(/unread/i);
  unmount();
  expect(render(<SessionRow {...shared} />).container.innerHTML).not.toMatch(/unread/i);
});

it("draws the provisional title as a skeleton, like a regeneration, only while the model's title is pending", () => {
  const props = { renaming: false, projectName: "app", hostName: null, hostId: null, hostAway: null, onEndRename: vi.fn() };
  const { container, unmount } = render(<SessionRow {...props} thread={{ ...thread, titlePending: true }} />);
  const title = container.querySelector(".skeleton");
  expect(title?.textContent).toBe("Session one");
  // As wide as the title it stands for, not as the line, and no shimmering text left over.
  expect(title?.className).not.toContain("flex-1");
  expect(container.querySelector(".shimmer")).toBeNull();
  unmount();
  expect(render(<SessionRow {...props} thread={thread} />).container.querySelector(".skeleton")).toBeNull();
});

it("opens an unread reply at its start again from a phone's list, not from the row beside the conversation", () => {
  const props = { renaming: false, projectName: "app", hostName: null, hostId: null, hostAway: null, onEndRename: vi.fn() };
  const unread = { ...thread, lastActivity: Date.now(), lastVisitedAt: 1 };
  const press = (onSelect?: () => void) => {
    useAppStore.setState({ threads: { t1: unread } });
    useSelection.setState({ threadId: "t1", unreadReply: null });
    const { unmount } = render(<SessionRow {...props} thread={unread} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: /Session one/ }));
    unmount();
    return useSelection.getState().unreadReply;
  };
  expect(press()).toBeNull();
  expect(press(vi.fn())).not.toBeNull();
  useAppStore.setState({ threads: {} });
});
