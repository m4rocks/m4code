import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";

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
  archivedAt: null,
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
      depth={0}
      childCount={2}
      childrenOpen={false}
      renaming={renaming}
      projectName="app"
      hostName={null}
      isLocalHost
      hostAway={null}
      onToggleChildren={vi.fn()}
      onEndRename={vi.fn()}
    />,
  );
}

beforeEach(() => useSelection.setState({ threadId: null }));
afterEach(cleanup);

// `fireEvent` answers false when a handler prevented the key, which is what keeps the browser from typing a space or
// pressing a button.
it("leaves a space typed into the name being edited to the name", () => {
  row(true);
  expect(fireEvent.keyDown(screen.getByRole("textbox"), { key: " " })).toBe(true);
  expect(useSelection.getState().threadId).toBeNull();
});

it("leaves Enter on the subagent toggle to the toggle", () => {
  row(false);
  expect(fireEvent.keyDown(screen.getByRole("button", { name: "Show sessions under Session one" }), { key: "Enter" })).toBe(true);
  expect(useSelection.getState().threadId).toBeNull();
});

it("opens the session on Enter on the row itself", () => {
  row(false);
  fireEvent.keyDown(screen.getByRole("button", { name: /^Session one,/ }), { key: "Enter" });
  expect(useSelection.getState().threadId).toBe("t1");
});
