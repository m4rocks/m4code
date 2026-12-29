import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { Entry } from "@/protocol/Entry";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import { api } from "@/runtime/api";
import { usePendingSends } from "@/runtime/pendingSends";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { installKeybindings } from "@/shell/commands/keybindings";

import { ChatView } from "./ChatView";
// The side effect registers the find command; the chord is the app's, installed here as the shell installs it.
import "./find/commands";
import { useFind } from "./find/useFind";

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
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 10,
    costUsd: null,
    context: { used: 12_300, size: 200_000 },
    native: false,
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
    turns: [],
    configErrors: [],
    attachedGithub: [],
    linkedSessions: [],
  },
};

const originalRect = Element.prototype.getBoundingClientRect;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
  // The branch chip reads the folder's branches through React Query.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ChatView threadId="t1" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("ChatView", () => {
  it("shows a deferred steer in chat without queue controls", () => {
    useAppStore.getState().setDetails("t1", {
      ...detail,
      state: { ...detail.state, queued: [{ ...detail.state.queued[0]!, origin: { kind: "steer" } }] },
    });
    renderChat();
    expect(screen.getByText("Steered")).toBeTruthy();
    expect(screen.getByText(/Waiting for agent to read/)).toBeTruthy();
    expect(screen.queryByText(/queued/i)).toBeNull();
  });

  it("does not show a steered usage notice as the user's message", () => {
    const text = "[m4code usage notice] You are approaching your 5-hour usage limit (92% used).";
    useAppStore.getState().setDetails("t1", {
      ...detail,
      state: { ...detail.state, queued: [{ ...detail.state.queued[0]!, text, origin: { kind: "steer" } }] },
    });
    renderChat();
    expect(screen.queryByText("Steered")).toBeNull();
    expect(screen.queryByText(/usage notice/)).toBeNull();
  });

  it("shows a queued image beside its caption and in the collapsed preview", async () => {
    const download = vi.spyOn(api, "downloadAttachment").mockResolvedValue({
      attachment: { id: "icon", name: "icon.png", mime: "image/png", bytes: 1 },
      blob: new Blob(["x"], { type: "image/png" }),
    });
    useAppStore.getState().setDetails("t1", {
      ...detail,
      state: {
        ...detail.state!,
        queued: [{
          id: "q2",
          text: "Check @src/main.ts [file: notes.txt] [image 1: icon.png]",
          attachments: ["notes", "icon"],
          createdAt: 4,
        }],
      },
    });
    renderChat();
    expect(await screen.findByAltText("icon.png")).toBeTruthy();
    expect(download).toHaveBeenCalledWith("t1", "icon");
    expect(download).toHaveBeenCalledTimes(1);
    expect(screen.getByText("1 attachment")).toBeTruthy();
    const queue = screen.getByRole("button", { name: /Up next/ });
    fireEvent.click(queue);
    expect(queue.textContent).toContain("Check @src/main.ts notes.txt");
    expect(queue.textContent).not.toContain("[image");
    expect(queue.querySelector("img")?.alt).toBe("icon.png");
  });

  it("renders the conversation and the queued message", () => {
    renderChat();
    expect(screen.getAllByText("Fix the parser").length).toBeGreaterThan(0);
    const queue = screen.getByRole("button", { name: /Up next/ });
    expect(screen.getByText("Also rename it")).toBeTruthy();
    fireEvent.click(queue);
    expect(queue.textContent).toContain("Also rename it");
    fireEvent.click(queue);
    expect(queue.textContent).toContain("After this turn");
  });
});

describe("ChatTimeline", () => {
  it("keeps earlier words mounted as the answer grows and leaves code intact", () => {
    const reply = (text: string) => useAppStore.getState().setDetails("t1", {
      ...detail,
      entries: [{ User: "Fix the parser" }, { Agent: text }],
      state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() },
    });
    reply("Checking the");
    renderChat();
    const first = screen.getByText("Checking");
    expect(first.className).toContain("reply-word");
    act(() => reply("Checking the `parse()` **parser function**"));
    expect(screen.getByText("Checking")).toBe(first);
    expect(screen.getByText("parse()").tagName).toBe("CODE");
    expect(screen.getByText("function").closest("strong")).toBeTruthy();
  });

  it("opens a single tool call's output when its row is clicked", () => {
    useAppStore.getState().setDetails("t1", {
      ...detail,
      entries: [
        { User: "Fix the parser" },
        {
          Tool: {
            id: "a",
            title: "Read tokenizer.rs",
            kind: "read",
            status: "Done",
            content: [],
            locations: [],
            subagent: null,
            details: {
              command: null,
              stdout: "the file's first line",
              stderr: null,
              output: null,
              elapsed_ms: 40,
              exit_code: null,
              terminal_running: false,
              end_line: null,
              server: null,
              request: null,
              response: null,
            },
          },
        },
      ],
      state: { ...detail.state!, pending: [], queued: [] },
    });
    renderChat();

    expect(screen.queryByText("the file's first line")).toBeNull();
    // The latest work is the status's alone. Opening it lists the steps, and clicking the tool opens its output.
    expect(screen.queryByRole("button", { name: /Read tokenizer\.rs/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Working/ }));
    fireEvent.click(screen.getByRole("button", { name: /Read tokenizer\.rs, show the details/ }));
    expect(screen.getByText("the file's first line")).toBeTruthy();
  });

  it("finds a row's words with Ctrl+F, counts them and closes on Escape", () => {
    useFind.setState({ open: false, query: "", cursor: 0, count: 0 });
    useAppStore.getState().setDetails("t1", {
      ...detail,
      state: { ...detail.state!, pending: [], queued: [] },
    });
    // The chord is the app's, which only answers while a session is open; installed here as the shell installs it.
    useSelection.setState({ threadId: "t1" });
    const off = installKeybindings();
    try {
      renderChat();
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    } finally {
      off();
    }
    // The prompt and the answer both say "parser"; only the tool call names the file.
    fireEvent.change(screen.getByLabelText("Find in session"), { target: { value: "parser" } });
    expect(screen.getByText("1 of 2")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Find in session"), { target: { value: "tokenizer.rs" } });
    expect(screen.getByText("1 of 1")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("Find in session")).toBeNull();
  });

  it("shows live elapsed time while a turn is actively working", () => {
    useAppStore.getState().setDetails("t1", {
      ...detail,
      entries: [{ User: "Fix the parser" }, { Thought: "Checking the grammar" }],
      state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() - 42_000 },
    });
    renderChat();
    // The live line says it is thinking and for how long; the tail under it shows the thought at a glance.
    expect(screen.getByText("42s")).toBeTruthy();
    expect(screen.getByText("Thinking")).toBeTruthy();
    expect(screen.getByText(/Checking the grammar/)).toBeTruthy();
  });

  it("shows a sent message at once, then the host's own in its place", () => {
    useAppStore.getState().setDetails("t1", {
      ...detail,
      summary: { ...detail.summary, status: "idle" },
      entries: [{ User: "Fix the parser" }, { Agent: "Fixed." }],
      state: { ...detail.state!, pending: [], queued: [], turnStartedAt: null },
    });
    usePendingSends.getState().add({ threadId: "t1", text: "Now the lexer", after: 2 });
    renderChat();
    expect(screen.getAllByText("Now the lexer")).toHaveLength(1);
    act(() => {
      useAppStore.getState().setDetails("t1", {
        ...detail,
        summary: { ...detail.summary, status: "working" },
        entries: [{ User: "Fix the parser" }, { Agent: "Fixed." }, { User: "Now the lexer" }],
        state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() },
      });
    });
    expect(screen.getAllByText("Now the lexer")).toHaveLength(1);
    expect(usePendingSends.getState().byThread.t1).toBeUndefined();
  });

  it("keeps one bubble for a steer, from sending it until the agent has read it", () => {
    const now = Date.now();
    const step = (id: string) => ({ Tool: { id, title: id, kind: "execute", status: "Done" as const, content: [], locations: [], subagent: null } });
    const steer = { id: "q9", text: "Use the lexer", attachments: [], createdAt: now, origin: { kind: "steer" as const } };
    const entries: Entry[] = [{ User: "Fix the parser" }, step("one")];
    const show = (queued: QueuedMessage[], origins?: ThreadDetail["entryOrigins"]) => act(() => {
      useAppStore.getState().setDetails("t1", {
        ...detail, summary: { ...detail.summary, status: "working" }, entries: [...entries], entryTimestamps: entries.map(() => now + 1), entryOrigins: origins,
        state: { ...detail.state, pending: [], queued, turnStartedAt: now },
      });
    });
    show([]);
    renderChat();
    act(() => void usePendingSends.getState().add({ threadId: "t1", text: steer.text, origin: steer.origin, after: entries.length }));
    const bubble = screen.getByText(steer.text);
    const same = () => {
      expect(screen.getByText(steer.text) === bubble).toBe(true);
      expect(screen.getAllByText("Steered")).toHaveLength(1);
    };
    same();
    // The agent goes on working, and the host queues the steer until it can be read.
    entries.push(step("two"));
    show([]);
    same();
    show([steer]);
    same();
    entries.push(step("three"));
    show([steer]);
    same();
    // It joins the conversation a moment before it leaves the queue.
    entries.push({ User: steer.text });
    const origins = entries.map((entry) => ("User" in entry && entry.User === steer.text ? steer.origin : null));
    show([steer], origins);
    same();
    show([], origins);
    same();
    expect(usePendingSends.getState().byThread.t1).toBeUndefined();
  });

  it("keeps one bubble for a steer sent from another device", () => {
    const now = Date.now();
    const steer = { id: "q9", text: "Use the lexer", attachments: [], createdAt: now, origin: { kind: "steer" as const } };
    const show = (entries: Entry[], queued: QueuedMessage[]) => act(() => {
      useAppStore.getState().setDetails("t1", {
        ...detail, summary: { ...detail.summary, status: "working" }, entries, entryTimestamps: entries.map(() => now + 1),
        entryOrigins: entries.map((_, at) => (at === 1 ? steer.origin : null)), state: { ...detail.state, pending: [], queued, turnStartedAt: now },
      });
    });
    show([{ User: "Fix the parser" }], [steer]);
    renderChat();
    const bubble = screen.getByText(steer.text);
    show([{ User: "Fix the parser" }, { User: steer.text }], [steer]);
    expect(screen.getByText(steer.text) === bubble).toBe(true);
    show([{ User: "Fix the parser" }, { User: steer.text }], []);
    expect(screen.getByText(steer.text) === bubble).toBe(true);
  });

  it("drops a held steer that leaves the queue without being read", () => {
    const steer = { id: "q9", text: "Use the lexer", attachments: [], createdAt: Date.now(), origin: { kind: "steer" as const } };
    const show = (queued: QueuedMessage[]) => act(() => {
      useAppStore.getState().setDetails("t1", { ...detail, summary: { ...detail.summary, status: "working" }, state: { ...detail.state, pending: [], queued, turnStartedAt: Date.now() } });
    });
    show([]);
    renderChat();
    act(() => void usePendingSends.getState().add({ threadId: "t1", text: steer.text, origin: steer.origin, after: detail.entries.length }));
    show([steer]);
    expect(screen.getAllByText(steer.text)).toHaveLength(1);
    show([]);
    expect(screen.queryByText(steer.text)).toBeNull();
  });

  it("folds a finished turn to its last words under an outcome receipt", () => {
    useAppStore.getState().setDetails("t1", {
      ...detail,
      summary: { ...detail.summary, status: "idle" },
      entries: [{ User: "Fix the parser" }, { Agent: "Reading the grammar." }, { Thought: "the rule is wrong" }, { Agent: "Fixed." }],
      state: {
        ...detail.state!,
        pending: [],
        queued: [],
        turnStartedAt: null,
        turns: [{ entryIndex: 0, startedAt: 1_000, endedAt: 64_000 }],
      },
    });
    renderChat();
    expect(screen.getByText("Fixed.")).toBeTruthy();
    expect(screen.getByText("Worked for 1m 3s")).toBeTruthy();
    expect(screen.queryByText("Reading the grammar.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Worked for 1m 3s/ }));
    expect(screen.getByText("Reading the grammar.")).toBeTruthy();
  });

  it("keeps what the agent said where it was written, with the work between it and one status after all of it", () => {
    const tool = (id: string, title: string, kind: string, status: "Done" | "Running") => ({
      Tool: { id, title, kind, status, content: [], locations: [], subagent: null },
    });
    useAppStore.getState().setDetails("t1", {
      ...detail,
      summary: { ...detail.summary, status: "working" },
      entries: [
        { User: "Fix the terminal" },
        tool("read-1", "Read terminal.tsx", "read", "Done"),
        { Notice: { text: "Nudged the agent to consult the advisor (repeating tool calls).", error: false, event: null } },
        { Agent: "Moving to a new worktree." },
        { Notice: { text: "Moved into a new worktree terminal-fixes.", error: false, event: null } },
        tool("exec-1", "grep font package.json", "execute", "Running"),
      ],
      state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() - 19_000 },
    });
    renderChat();

    const order = [
      screen.getByRole("button", { name: /^Advisor nudged\./ }),
      screen.getByRole("button", { name: /^Explored 1 item/ }),
      screen.getByText("Moving to a new worktree."),
      screen.getByText("Moved into a new worktree terminal-fixes."),
      screen.getByText("Working"),
      screen.getByText("grep font package.json"),
    ];
    for (let at = 1; at < order.length; at += 1) {
      expect(order[at - 1]!.compareDocumentPosition(order[at]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getByText("19s")).toBeTruthy();

    // The small notice is named above its closed line, and opening it shows it where it happened.
    fireEvent.click(screen.getByRole("button", { name: /^Advisor nudged\./ }));
    expect(screen.getByText(/Nudged the agent to consult/)).toBeTruthy();
  });

  it("shows Starting <adapter> as a line under the Working header while starting a session", () => {
    useAppStore.setState({
      harnesses: [
        {
          harness: "claude",
          name: "Claude Code",
          enabled: true,
          problem: null,
          models: [],
          efforts: [],
          permissions: [],
          capabilities: [],
          steering: "active",
          steeringInterruptsTools: false,
          steeringAcceptsAttachments: true,
          commands: [],
        },
      ],
    });
    useAppStore.getState().setDetails("t1", {
      ...detail,
      summary: { ...detail.summary, status: "starting" },
      entries: [],
      state: { ...detail.state!, pending: [], queued: [], turnStartedAt: null },
    });
    usePendingSends.getState().add({ threadId: "t1", text: "Hello", after: 0 });
    renderChat();

    const working = screen.getByText("Working");
    const startingAdapter = screen.getByText("Starting Claude Code");
    expect(working.compareDocumentPosition(startingAdapter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the starting adapter in the working trace once it has started", () => {
    usePendingSends.setState({ byThread: {} });
    useAppStore.getState().setDetails("t1", {
      ...detail,
      summary: { ...detail.summary, status: "working" },
      entries: [
        { User: "Fix the parser" },
        {
          Tool: {
            id: "m4code:start:1",
            title: "Starting Claude Code",
            kind: "other",
            status: "Done",
            content: [],
            locations: [],
            subagent: null,
          },
        },
      ],
      state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() },
    });
    renderChat();

    const working = screen.getByText("Working");
    const startingAdapter = screen.getByText("Starting Claude Code");
    expect(working.compareDocumentPosition(startingAdapter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens at the bottom and follows it until the user scrolls away", () => {
    let resize: () => void = () => { throw new Error("Missing timeline observer"); };
    vi.stubGlobal("ResizeObserver", class extends ResizeObserver {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        this.callback = callback;
      }
      override observe(element: Element) {
        if (element.getAttribute("aria-label") === "Conversation") resize = () => this.callback([], this);
      }
    });
    try {
      let height = 480;
      let total = 1800;
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 120 });
      Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => height });
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => total });
      useAppStore.getState().setDetails("t1", {
        ...detail,
        entries: [{ User: "First" }, { Agent: "Reply" }, { User: "Last" }, { Agent: "Long reply" }],
      });
      renderChat();
      const box = screen.getByLabelText("Conversation");
      const opening = box.scrollTop;
      expect(opening).toBe(total);
      expect(box.querySelector("[data-sent]")).toBeNull();
      let top = opening;
      Object.defineProperty(box, "scrollTop", {
        configurable: true,
        get: () => top,
        set: (value: number) => { top = Math.min(value, total - height); },
      });
      height = 240;
      act(resize);
      expect(top).toBe(total - height);
      fireEvent.touchMove(box);
      box.scrollTop = 500;
      fireEvent.scroll(box);
      total += 300;
      act(resize);
      expect(top).toBe(500);
      fireEvent.touchMove(box);
      box.scrollTop = total - height;
      fireEvent.scroll(box);
      for (height of [480, 240]) {
        act(resize);
        fireEvent.scroll(box);
        expect(top).toBe(total - height);
      }
      act(() => { usePendingSends.getState().add({ threadId: "t1", text: "Next", after: 4 }); });
      const sent = box.scrollTop;
      total += 600;
      act(resize);
      expect(box.scrollTop).toBe(sent);
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
      usePendingSends.setState({ byThread: {} });
    }
  });

  it("stops the turn on Escape while only a kept copy is on screen", () => {
    const interrupt = vi.spyOn(api, "interruptThread").mockResolvedValue(null);
    useAppStore.setState({ details: { t1: { entries: [{ User: "First" }, { Agent: "Reply" }], state: null, seeded: true } } });
    renderChat();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(interrupt).toHaveBeenCalledWith("t1");
  });

  it("opens at the bottom though it was clicked while loading", () => {
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 1800 });
    useAppStore.setState({ details: {} });
    renderChat();
    const box = screen.getByLabelText("Conversation");
    fireEvent.pointerDown(box, { pointerType: "mouse" });
    act(() => useAppStore.getState().setDetails("t1", detail));
    expect(box.scrollTop).toBe(1800);
  });

  it("draws no loading shape over the first message of a session just started", () => {
    useAppStore.setState({ details: {} });
    renderChat();
    expect(screen.getByText("Loading the conversation…")).toBeTruthy();
    act(() => { usePendingSends.getState().add({ threadId: "t1", text: "Hello there", after: 0 }); });
    expect(screen.getByText("Hello there")).toBeTruthy();
    expect(screen.queryByText("Loading the conversation…")).toBeNull();
    act(() => usePendingSends.setState({ byThread: {} }));
  });

  it("lets what a kept copy lacked settle at the bottom, not slide in as if just sent", () => {
    const { entries: _, ...rest } = detail;
    useAppStore.setState((state) => ({
      details: { ...state.details, t1: { entries: [{ User: "First" }, { Agent: "Reply" }], state: null, seeded: true } },
    }));
    renderChat();
    expect(screen.getByText("Reply")).toBeTruthy();
    act(() => useAppStore.getState().setDetails("t1", { ...rest, entries: [{ User: "First" }, { Agent: "Reply" }, { User: "Second" }, { Agent: "Newer" }] }));
    expect(screen.getByText("Newer")).toBeTruthy();
    expect(screen.getByLabelText("Conversation").querySelector("[data-sent]")).toBeNull();
  });

  function mountClampedScroller(scroller: HTMLElement, clientHeight: number, getContentHeight: () => number) {
    const content = scroller.firstElementChild as HTMLElement;
    const effectiveScrollHeight = () => {
      const match = content.style.minHeight.match(/calc\(100% \+ (\d+(?:\.\d+)?)px\)/);
      const min = match ? clientHeight + Number.parseFloat(match[1]!) : 0;
      return Math.max(getContentHeight(), min);
    };
    let top = 0;
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: effectiveScrollHeight,
    });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = Math.max(0, Math.min(value, Math.max(0, effectiveScrollHeight() - clientHeight)));
      },
    });
    return content;
  }

  it("anchors a newly sent message at the top and follows the bottom as the agent works until the user scrolls up", () => {
    const originalMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = ((query: string) =>
      query === "(prefers-reduced-motion: reduce)"
        ? ({
            matches: true,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : originalMatchMedia(query)) as typeof window.matchMedia;
    let resize: () => void = () => {};
    vi.stubGlobal("ResizeObserver", class extends ResizeObserver {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        this.callback = callback;
      }
      override observe(element: Element) {
        if (element.getAttribute("aria-label") === "Conversation") resize = () => this.callback([], this);
      }
    });
    let contentHeight = 480;
    const clientHeight = 480;
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 120,
    });
    try {
      usePendingSends.setState({ byThread: {} });
      useAppStore.getState().setDetails("t1", {
        ...detail,
        summary: { ...detail.summary, status: "idle" },
        entries: [{ User: "First question" }, { Agent: "First answer" }],
        state: { ...detail.state!, pending: [], queued: [], turnStartedAt: null },
      });
      renderChat();

      const scroller = screen.getByLabelText("Conversation");
      const content = mountClampedScroller(scroller, clientHeight, () => contentHeight);

      // Send a second user message: it anchors at the top of the viewport.
      contentHeight = 520;
      act(() => {
        usePendingSends.getState().add({ threadId: "t1", text: "Second question", after: 2 });
      });

      const anchoredTop = scroller.scrollTop;
      expect(anchoredTop).toBeGreaterThan(0);
      expect(content.style.minHeight).toBe(`calc(100% + ${anchoredTop}px)`);

      // While the agent's reply still fits below the bubble, the bubble stays at the top.
      contentHeight = clientHeight + anchoredTop;
      act(() => {
        useAppStore.getState().setDetails("t1", {
          ...detail,
          summary: { ...detail.summary, status: "working" },
          entries: [
            { User: "First question" },
            { Agent: "First answer" },
            { User: "Second question" },
            { Agent: "Short reply..." },
          ],
          state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() },
        });
      });
      act(resize);
      expect(scroller.scrollTop).toBe(anchoredTop);

      // Once the agent's work grows past the viewport, the timeline automatically scrolls down to follow it.
      contentHeight = 1400;
      act(() => {
        useAppStore.getState().setDetails("t1", {
          ...detail,
          summary: { ...detail.summary, status: "working" },
          entries: [
            { User: "First question" },
            { Agent: "First answer" },
            { User: "Second question" },
            { Agent: "Streaming paragraph one...\n\nStreaming paragraph two." },
          ],
          state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() },
        });
      });
      act(resize);
      expect(scroller.scrollTop).toBe(1400 - clientHeight);

      // User scrolls up while the agent keeps streaming: autoscroll stops and scrollTop stays put.
      fireEvent.wheel(scroller, { deltaY: -120 });
      scroller.scrollTop = 400;
      fireEvent.scroll(scroller);

      contentHeight = 2000;
      act(() => {
        useAppStore.getState().setDetails("t1", {
          ...detail,
          summary: { ...detail.summary, status: "working" },
          entries: [
            { User: "First question" },
            { Agent: "First answer" },
            { User: "Second question" },
            { Agent: "Streaming paragraph one...\n\nStreaming paragraph two.\n\nEven more text." },
          ],
          state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() },
        });
      });
      act(resize);
      expect(scroller.scrollTop).toBe(400);
    } finally {
      vi.unstubAllGlobals();
      window.matchMedia = originalMatchMedia;
      Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
      usePendingSends.setState({ byThread: {} });
    }
  });

  it("anchors an unread steered message at the top even while a live trace sits above it", () => {
    const originalMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = ((query: string) =>
      query === "(prefers-reduced-motion: reduce)"
        ? ({
            matches: true,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : originalMatchMedia(query)) as typeof window.matchMedia;
    const clientHeight = 480;
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 120,
    });
    try {
      usePendingSends.setState({ byThread: {} });
      useAppStore.getState().setDetails("t1", {
        ...detail,
        summary: { ...detail.summary, status: "working" },
        entries: [
          { User: "First question" },
          {
            Tool: {
              id: "read-1",
              title: "Read tokenizer.rs",
              kind: "read",
              status: "Running",
              content: [],
              locations: [],
              subagent: null,
            },
          },
          { Agent: "Working on it..." },
        ],
        state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() },
      });
      renderChat();

      const scroller = screen.getByLabelText("Conversation");
      const content = mountClampedScroller(scroller, clientHeight, () => 480);
      // Send a steered message while the turn is still running and the agent has not read it yet.
      act(() => {
        usePendingSends.getState().add({
          threadId: "t1",
          text: "Steer to the top",
          origin: { kind: "steer" },
          after: 3,
        });
      });

      const steeredRow = screen.getByText("Steer to the top").closest("[data-index]") as HTMLElement;
      const steeredTop = Number.parseFloat(steeredRow.style.top) - 16;
      expect(steeredTop).toBeGreaterThan(0);
      expect(scroller.scrollTop).toBe(steeredTop);
      expect(content.style.minHeight).toBe(`calc(100% + ${steeredTop}px)`);

      // Host moves the unread steer into the deferred steer queue: scroll stays anchored on the steered message.
      act(() => {
        useAppStore.getState().setDetails("t1", {
          ...detail,
          summary: { ...detail.summary, status: "working" },
          entries: [
            { User: "First question" },
            {
              Tool: {
                id: "read-1",
                title: "Read tokenizer.rs",
                kind: "read",
                status: "Running",
                content: [],
                locations: [],
                subagent: null,
              },
            },
            { Agent: "Working on it..." },
          ],
          state: {
            ...detail.state!,
            pending: [],
            queued: [{ id: "q-steer", text: "Steer to the top", attachments: [], createdAt: 5, origin: { kind: "steer" } }],
            turnStartedAt: Date.now(),
          },
        });
      });
      expect(scroller.scrollTop).toBe(steeredTop);
      expect(content.style.minHeight).toBe(`calc(100% + ${steeredTop}px)`);

      // Host echoes the steer into entries before the agent produces output after it: still anchored on the steered message.
      act(() => {
        useAppStore.getState().setDetails("t1", {
          ...detail,
          summary: { ...detail.summary, status: "working" },
          entries: [
            { User: "First question" },
            {
              Tool: {
                id: "read-1",
                title: "Read tokenizer.rs",
                kind: "read",
                status: "Running",
                content: [],
                locations: [],
                subagent: null,
              },
            },
            { Agent: "Working on it..." },
            { User: "Steer to the top" },
          ],
          entryOrigins: [null, null, null, { kind: "steer" }],
          state: { ...detail.state!, pending: [], queued: [], turnStartedAt: Date.now() },
        });
      });
      expect(scroller.scrollTop).toBe(steeredTop);
      expect(content.style.minHeight).toBe(`calc(100% + ${steeredTop}px)`);
    } finally {
      window.matchMedia = originalMatchMedia;
      Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
      usePendingSends.setState({ byThread: {} });
    }
  });
});

describe("session progress", () => {
  afterEach(() => useAppStore.setState({ threads: {} }));

  it("shows the current objective before tools start and keeps hidden prompts out of the checklist", () => {
    const state = { ...detail.state, pending: [], queued: [] };
    const show = (User: string) => useAppStore.getState().setDetails("t1", { ...detail, entries: [{ User }], state });
    show("Fix **the parser**\nMore details");
    renderChat();
    expect(screen.getByRole("button", { name: "Now · Fix the parser" })).toBeTruthy();
    act(() => show("[m4code notice] Internal text"));
    expect(screen.getByRole("button", { name: "Now · Working…" })).toBeTruthy();
  });

  it("keeps a checklist without model updates and switches to the supplied plan in place", () => {
    const state = { ...detail.state, pending: [], queued: [], turns: [{ entryIndex: 2, startedAt: 1000, endedAt: null }] };
    const tool = (id: string, title: string, status: "Done" | "Running" | "Failed" | "Ended"): Entry => ({
      Tool: { id, title, status, kind: "read", locations: [], content: [], subagent: null },
    });
    const entries = [
      { User: "Old task" }, tool("old", "Old read", "Done"), { User: "Fix the parser" },
      tool("m4code:start:1", "Starting agent", "Done"),
      tool("1", "Inspect tokenizer", "Done"), tool("2", "Stopped read", "Ended"),
      tool("3", "Missing file", "Failed"), tool("4", "Read parser", "Running"),
    ];
    useAppStore.getState().setDetails("t1", { ...detail, entries, state });
    renderChat();
    const button = screen.getByRole("button", { name: "Now · Read parser" });
    fireEvent.click(button);
    const list = screen.getByRole("list", { name: "Session progress" });
    expect(Array.from(list.children, (row) => row.textContent)).toEqual([
      "In progress — Read parser", "Failed — Missing file", "Stopped — Stopped read", "Completed — Inspect tokenizer",
    ]);
    const plan = [{ text: "Check tokenizer", status: "in_progress" }];
    act(() => useAppStore.getState().setDetails("t1", { ...detail, entries, state: { ...state, plan } }));
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(list.textContent).toBe("In progress — Check tokenizer");
    act(() => useAppStore.getState().setDetails("t1", { ...detail, entries, state }));
    expect(list.children).toHaveLength(4);
    act(() => useAppStore.getState().setDetails("t1", {
      ...detail, entries, state: { ...state, turnStartedAt: null }, summary: { ...detail.summary, status: "idle" },
    }));
    expect(screen.queryByRole("list", { name: "Session progress" })).toBeNull();
  });

  it("tracks the current task and stays open until the last nested worker settles", () => {
    const plan = [
      { text: "Read code", status: "completed" },
      { text: "Write fix", status: "in_progress" },
      { text: "Check changes", status: "pending" },
    ];
    const state = { ...detail.state, pending: [], queued: [], plan };
    useAppStore.getState().setDetails("t1", { ...detail, state });
    renderChat();
    const toggle = screen.getByRole("button", { name: /1 of 3 tasks complete Write fix/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByRole("list", { name: "Session progress" }).children).toHaveLength(3);
    const child = { ...detail.summary, id: "worker", parentId: "t1", status: "idle" as const };
    const nested = { ...detail.summary, id: "nested", parentId: "worker", title: "Test parser" };
    act(() => {
      useAppStore.setState(({ threads }) => ({ threads: { ...threads, worker: child, nested } }));
      useAppStore.getState().setDetails("t1", {
        ...detail, summary: { ...detail.summary, status: "idle" },
        state: { ...state, turnStartedAt: null, plan: plan.map((item) => ({ ...item, status: "completed" })) },
      });
    });
    expect(screen.getByRole("button", { name: /3 of 3 tasks complete Progress 1 subagent/ })).toBeTruthy();
    expect(screen.getByText("Test parser")).toBeTruthy();
    act(() => useAppStore.setState(({ threads }) => ({
      threads: { ...threads, nested: { ...nested, status: "failed" } },
    })));
    expect(screen.queryByRole("button", { name: /tasks complete/ })).toBeNull();
  });

  it("shows active workers without a plan and ignores side chats and closed workers", () => {
    const worker = { ...detail.summary, parentId: "t1", id: "helper", title: "Inspect tokenizer" };
    useAppStore.setState(({ threads }) => ({
      threads: {
        ...threads, helper: worker,
        side: { ...worker, id: "side", side: true },
        closed: { ...worker, id: "closed", closedAt: 12 },
      },
    }));
    renderChat();
    expect(screen.getByRole("button", { name: /Inspect tokenizer 1 subagent/ })).toBeTruthy();
    act(() => useAppStore.setState(({ threads }) => ({
      threads: { ...threads, helper: { ...worker, status: "idle" } },
    })));
    expect(screen.queryByRole("button", { name: /Inspect tokenizer 1 subagent/ })).toBeNull();
  });
});
