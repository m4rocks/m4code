import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useEditor } from "@/editor/editorStore";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { ChatMarkdown } from "./ChatMarkdown";

/**
 * Agent markdown links: a URL leaves through the platform seam, a path the agent wrote becomes an editor tab, and
 * a link with nowhere to go is plain text instead of a click that swallows itself.
 */

const openExternal = vi.fn(() => Promise.resolve());

vi.mock("@/platform", () => ({
  getPlatform: () => Promise.resolve({ openExternal }),
}));

function thread(): ThreadSummary {
  return {
    id: "t1",
    projectId: null,
    cwd: "/work/app",
    title: "A session",
    harness: "claude",
    model: null,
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
  openExternal.mockClear();
  useEditor.setState({ tabs: [], active: 0, drafts: {}, closing: null, quickOpen: false });
  useShellLayout.setState({ editorOpen: false });
  useAppStore.setState({ threads: { t1: thread() } });
  useSelection.setState({ threadId: "t1" });
});

afterEach(cleanup);

describe("ChatMarkdown links", () => {
  it("opens a relative path in the editor, resolved against the session folder", () => {
    render(<ChatMarkdown text={"See [tokenizer.ts:12](src/tokenizer.ts:12)."} />);
    fireEvent.click(screen.getByText("tokenizer.ts:12"));

    expect(useEditor.getState().tabs).toEqual([{ kind: "file", path: "/work/app/src/tokenizer.ts" }]);
    expect(useShellLayout.getState().editorOpen).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("hands a web link to the platform", async () => {
    render(<ChatMarkdown text={"Look at [the docs](https://example.com/docs)."} />);
    fireEvent.click(screen.getByText("the docs"));

    await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://example.com/docs"));
    expect(useEditor.getState().tabs).toEqual([]);
  });

  it("renders a link it cannot follow as plain text", () => {
    render(<ChatMarkdown text={"Call [support](tel:+1234)."} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("support")).toBeTruthy();
  });
});
