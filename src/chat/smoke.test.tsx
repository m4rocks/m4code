import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ThreadDetail } from "@/protocol/ThreadDetail";
import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { ChatView } from "./ChatView";

/**
 * A mount test for the whole view: the header, the virtualized timeline, the composer and the queued strip have
 * to render against a real store without throwing. Row behavior itself is covered by the logic tests.
 */

const detail: ThreadDetail = {
  summary: {
    id: "t1",
    projectId: null,
    cwd: "/tmp/demo",
    title: "Fix the parser",
    harness: "claude",
    model: "claude-sonnet",
    effort: "high",
    permission: "auto",
    status: "working",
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
    tokens: 10,
    costUsd: null,
    context: { used: 12_300, size: 200_000 },
    limitPolicy: { kind: "pause" },
  },
  entries: [
    { User: "Fix the parser" },
    { Thought: "Reading the tokenizer" },
    {
      Tool: {
        id: "a",
        title: "Read tokenizer.rs",
        kind: "read",
        status: "Done",
        content: [],
        locations: [["src/tokenizer.rs", 12]],
        subagent: null,
      },
    },
    { Agent: "The parser is fixed." },
  ],
  state: {
    plan: [],
    commands: [],
    config: [],
    modes: [],
    mode: null,
    cacheUsage: {
      turns: 1,
      input_tokens: 1,
      cached_read_tokens: 0,
      cached_write_tokens: 0,
      output_tokens: 1,
      last_input_tokens: 1,
      last_cached_read_tokens: 0,
      last_cached_write_tokens: 0,
    },
    pending: [
      {
        kind: "permission",
        id: "p1",
        title: "Run the test suite?",
        tool: null,
        options: [{ id: "allow", name: "Allow", kind: "allow_once" }],
      },
    ],
    queued: [{ id: "q1", text: "Also rename it", attachments: [], createdAt: 3 }],
    turnStartedAt: 1_000,
    checkpoints: [
      { ordinal: 0, gitRef: "refs/0", entryIndex: 0, createdAt: 1, prompt: "Fix the parser" },
    ],
    configErrors: [],
  },
};

const originalRect = Element.prototype.getBoundingClientRect;

afterEach(() => {
  Element.prototype.getBoundingClientRect = originalRect;
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
});

beforeEach(() => {
  useAppStore.getState().setDetails("t1", detail);
  // The virtualizer measures its scroller, which happy-dom reports as zero-sized.
  Element.prototype.getBoundingClientRect = function rect() {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 640,
      bottom: 480,
      width: 640,
      height: 480,
      toJSON: () => ({}),
    } as DOMRect;
  };
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 480,
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get: () => 480,
  });
});

function renderChat() {
  return render(
    <TooltipProvider>
      <ChatView threadId="t1" />
    </TooltipProvider>,
  );
}

describe("ChatView", () => {
  it("names the session, its agent, its status and its context use", () => {
    renderChat();
    expect(screen.getByLabelText("Fix the parser, double-click to rename")).toBeTruthy();
    expect(screen.getByText("claude-sonnet")).toBeTruthy();
    expect(screen.getByText("Working")).toBeTruthy();
    expect(screen.getByTitle("Context: 12.3k / 200k tokens (6% of the window)")).toBeTruthy();
  });

  it("renders the conversation and the queued message", () => {
    renderChat();
    // Once in the header, once as the user's message.
    expect(screen.getAllByText("Fix the parser").length).toBeGreaterThan(1);
    expect(screen.getAllByText("Also rename it").length).toBeGreaterThan(0);
  });
});
