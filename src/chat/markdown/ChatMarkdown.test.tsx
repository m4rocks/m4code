import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
  };
}

beforeEach(() => {
  openExternal.mockClear();
  useEditor.setState({ tabs: [], active: 0, drafts: {}, closing: null, quickOpen: false });
  useShellLayout.setState({ expanded: null });
  useAppStore.setState({ threads: { t1: thread() } });
  useSelection.setState({ threadId: "t1" });
});

afterEach(cleanup);

describe("ChatMarkdown links", () => {
  it("opens a relative path in the editor, resolved against the session folder", () => {
    render(<ChatMarkdown text={"See [tokenizer.ts:12](src/tokenizer.ts:12)."} />);
    fireEvent.click(screen.getByText("tokenizer.ts:12"));

    expect(useEditor.getState().tabs).toEqual([{ kind: "file", path: "/work/app/src/tokenizer.ts" }]);
    expect(useShellLayout.getState().expanded === "editor").toBe(true);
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

describe("a message the user sent", () => {
  it("draws its references as the composer's badges and its quote as the citation card", () => {
    const text = "> Which button?\n\nSee @src/app.ts:12 and [image: shot.png]";
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <ChatMarkdown text={text} sentIn="t1" />
      </QueryClientProvider>,
    );
    expect(screen.getByTitle("@src/app.ts:12").textContent).toBe("app.ts:12");
    expect(screen.getByTitle("shot.png").textContent).toBe("shot.png");
    expect(screen.getByTitle("Which button?").textContent).toContain("Which button?");
    expect(container.querySelector("blockquote")).toBeNull();
  });

  it("leaves an agent's text as it is", () => {
    render(<ChatMarkdown text="See @src/app.ts:12" />);
    expect(screen.getByText("See @src/app.ts:12")).toBeTruthy();
  });
});
