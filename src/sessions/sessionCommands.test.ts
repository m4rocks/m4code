import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useEditor } from "@/editor/editorStore";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { installKeybindings } from "@/shell/commands/keybindings";

import "./sessionCommands";

/**
 * The session commands' keys, pressed as real keydown events through `installKeybindings`. The browser-tab chords
 * exist only while `window.m4code` marks the desktop window; a browser tab keeps its own keys.
 */

const mocks = vi.hoisted(() => ({
  startNewSession: vi.fn(),
  triageThread: vi.fn(async () => null),
}));

vi.mock("@/sessions/newSession", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/sessions/newSession")>();
  return { ...actual, startNewSession: mocks.startNewSession };
});

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return { ...actual, api: { ...actual.api, triageThread: mocks.triageThread } };
});

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";

function onPlatform(userAgent: string): void {
  Object.defineProperty(navigator, "userAgent", { value: userAgent, configurable: true });
}

/** The marker Electron injects into the desktop window; `isDesktop()` reads it on every keystroke. */
function markDesktop(on: boolean): void {
  const flag = window as unknown as Record<string, unknown>;
  if (on) flag.m4code = {};
  else delete flag.m4code;
}

function press(init: KeyboardEventInit): KeyboardEvent {
  // Cancelable, like a real keydown: the app calls `preventDefault` on the chords it takes.
  const event = new KeyboardEvent("keydown", { cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
}

function thread(id: string, over: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    projectId: null,
    cwd: "/work/app",
    title: id,
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: 1,
    lastActivity: 1,
    lastVisitedAt: null,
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
    ...over,
  };
}

function setThreads(...list: ThreadSummary[]): void {
  useAppStore.setState({
    threads: Object.fromEntries(list.map((entry) => [entry.id, entry])),
    threadHosts: {},
    environments: {},
  });
}

/** Selection without the runtime's side effects; the commands read `useSelection.getState()` when they run. */
const realSelect = useSelection.getState().select;
const select = vi.fn((id: string | null) => useSelection.setState({ threadId: id }));

let uninstall: () => void;

beforeEach(() => {
  onPlatform(LINUX);
  setThreads();
  useSelection.setState({ threadId: null, select });
  select.mockClear();
  mocks.startNewSession.mockClear();
  mocks.triageThread.mockClear();
  useEditor.setState({ tabs: [], active: 0, drafts: {}, bases: {}, closing: null });
  uninstall = installKeybindings();
});

afterEach(() => {
  uninstall();
  markDesktop(false);
  document.querySelectorAll("[data-editor-pane]").forEach((pane) => pane.remove());
  useSelection.setState({ threadId: null, select: realSelect });
  setThreads();
});

describe("desktop window (window.m4code)", () => {
  beforeEach(() => {
    markDesktop(true);
  });

  it("Mod+T starts a new session", () => {
    const event = press({ key: "t", code: "KeyT", ctrlKey: true });
    expect(mocks.startNewSession).toHaveBeenCalledTimes(1);
    expect(mocks.startNewSession).toHaveBeenCalledWith(null);
    expect(event.defaultPrevented).toBe(true);
  });

  it("answers the mod chords to Command on macOS", () => {
    onPlatform(MAC);
    setThreads(thread("a", { createdAt: 1 }), thread("b", { createdAt: 2 }));
    press({ key: "t", code: "KeyT", metaKey: true });
    expect(mocks.startNewSession).toHaveBeenCalledWith(null);
    press({ key: "1", code: "Digit1", metaKey: true });
    // Newest first: b, a.
    expect(useSelection.getState().threadId).toBe("b");
  });

  it("Mod+W closes the active session", () => {
    setThreads(thread("a", { createdAt: 1 }), thread("b", { createdAt: 2 }));
    useSelection.setState({ threadId: "a" });
    const event = press({ key: "w", code: "KeyW", ctrlKey: true });
    expect(useAppStore.getState().threads["a"]?.closedAt).not.toBeNull();
    expect(mocks.triageThread).toHaveBeenCalledWith("a", "close");
    expect(event.defaultPrevented).toBe(true);
  });

  it("Mod+W yields to the editor's own chord across consecutive closes", () => {
    setThreads(thread("a", { createdAt: 1 }));
    useSelection.setState({ threadId: "a" });
    useEditor.setState({
      tabs: [
        { kind: "file", path: "/work/a.ts" },
        { kind: "file", path: "/work/b.ts" },
      ],
      active: 0,
    });
    const pane = document.createElement("div");
    pane.setAttribute("data-editor-pane", "");
    pane.tabIndex = -1;
    const inside = document.createElement("button");
    pane.appendChild(inside);
    document.body.appendChild(pane);
    inside.focus();

    const first = press({ key: "w", code: "KeyW", ctrlKey: true });
    // Simulate Monaco unmounting the closed tab's focused element: focus moved to `[data-editor-pane]`.
    inside.remove();
    expect(useEditor.getState().tabs).toEqual([{ kind: "file", path: "/work/b.ts" }]);
    expect(document.activeElement).toBe(pane);
    expect(first.defaultPrevented).toBe(true);

    const second = press({ key: "w", code: "KeyW", ctrlKey: true });
    expect(useEditor.getState().tabs).toEqual([]);
    expect(useAppStore.getState().threads["a"]?.closedAt).toBeNull();
    expect(mocks.triageThread).not.toHaveBeenCalled();
    expect(second.defaultPrevented).toBe(true);
  });

  it("Mod+W does not close the session from a terminal, side pane, dialog, or already-closed session", () => {
    setThreads(thread("a", { createdAt: 1 }), thread("closed", { createdAt: 2, closedAt: 50 }));
    useSelection.setState({ threadId: "a" });

    // Focused terminal (even on macOS where xterm does not consume Cmd+W).
    const term = document.createElement("div");
    term.className = "xterm";
    const termInput = document.createElement("textarea");
    term.appendChild(termInput);
    document.body.appendChild(term);
    termInput.focus();
    expect(press({ key: "w", code: "KeyW", ctrlKey: true }).defaultPrevented).toBe(false);
    // Ctrl+1 on Linux also stays in the focused terminal.
    expect(press({ key: "1", code: "Digit1", ctrlKey: true }).defaultPrevented).toBe(false);
    term.remove();

    // Focused side pane (subagent / GitHub split).
    const split = document.createElement("div");
    split.setAttribute("data-split-pane", "");
    const splitBtn = document.createElement("button");
    split.appendChild(splitBtn);
    document.body.appendChild(split);
    splitBtn.focus();
    expect(press({ key: "w", code: "KeyW", ctrlKey: true }).defaultPrevented).toBe(false);
    split.remove();

    // Open dialog overlay.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    expect(press({ key: "w", code: "KeyW", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press({ key: "Tab", code: "Tab", ctrlKey: true }).defaultPrevented).toBe(false);
    dialog.remove();

    // Already-closed session opened from the Closed shelf.
    useSelection.setState({ threadId: "closed" });
    expect(press({ key: "w", code: "KeyW", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(useAppStore.getState().threads["closed"]?.closedAt).toBe(50);
    expect(mocks.triageThread).not.toHaveBeenCalled();
  });

  it("Mod+W does nothing on Home, with no session open", () => {
    setThreads(thread("a", { createdAt: 1 }));
    const event = press({ key: "w", code: "KeyW", ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().threads["a"]?.closedAt).toBeNull();
    expect(mocks.triageThread).not.toHaveBeenCalled();
  });

  it("Mod+Shift+T reopens the most recently closed session, then the next one", () => {
    setThreads(
      thread("a", { createdAt: 1, closedAt: 100 }),
      thread("b", { createdAt: 2, closedAt: 200 }),
      thread("c", { createdAt: 3 }),
    );

    press({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().threads["b"]?.closedAt).toBeNull();
    expect(select).toHaveBeenLastCalledWith("b");
    expect(useSelection.getState().threadId).toBe("b");
    expect(mocks.triageThread).toHaveBeenCalledWith("b", "reopen");

    press({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().threads["a"]?.closedAt).toBeNull();
    expect(select).toHaveBeenLastCalledWith("a");
    expect(mocks.triageThread).toHaveBeenCalledWith("a", "reopen");

    // Nothing closed is left: a third press does nothing.
    press({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
    expect(select).toHaveBeenCalledTimes(2);
    expect(mocks.triageThread).toHaveBeenCalledTimes(2);
  });

  it("Ctrl+Tab and Mod+Shift+] cycle forward, Ctrl+Shift+Tab and Mod+Shift+[ backward", () => {
    // Newest first: c, b, a.
    setThreads(thread("a", { createdAt: 1 }), thread("b", { createdAt: 2 }), thread("c", { createdAt: 3 }));
    useSelection.setState({ threadId: "c" });

    press({ key: "Tab", code: "Tab", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("b");
    press({ key: "Tab", code: "Tab", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("a");
    press({ key: "Tab", code: "Tab", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("c");

    press({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    expect(useSelection.getState().threadId).toBe("a");

    press({ key: "}", code: "BracketRight", ctrlKey: true, shiftKey: true });
    expect(useSelection.getState().threadId).toBe("c");
    press({ key: "{", code: "BracketLeft", ctrlKey: true, shiftKey: true });
    expect(useSelection.getState().threadId).toBe("a");
  });

  it("Mod+1..Mod+8 jump to that place in the list and do nothing past its end", () => {
    // Newest first: c, b, a.
    setThreads(thread("a", { createdAt: 1 }), thread("b", { createdAt: 2 }), thread("c", { createdAt: 3 }));
    useSelection.setState({ threadId: "b" });

    press({ key: "1", code: "Digit1", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("c");
    press({ key: "2", code: "Digit2", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("b");
    press({ key: "3", code: "Digit3", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("a");

    const calls = select.mock.calls.length;
    press({ key: "4", code: "Digit4", ctrlKey: true });
    press({ key: "8", code: "Digit8", ctrlKey: true });
    expect(select.mock.calls.length).toBe(calls);
    expect(useSelection.getState().threadId).toBe("a");
  });

  it("Mod+9 jumps to the last session, even when the list runs past the eighth", () => {
    setThreads(thread("a", { createdAt: 1 }), thread("b", { createdAt: 2 }), thread("c", { createdAt: 3 }));
    useSelection.setState({ threadId: "c" });
    press({ key: "9", code: "Digit9", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("a");

    const many = Array.from({ length: 11 }, (_, at) => thread(`t${at + 1}`, { createdAt: at + 1 }));
    setThreads(...many);
    useSelection.setState({ threadId: "t11" });
    press({ key: "8", code: "Digit8", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("t4");
    press({ key: "9", code: "Digit9", ctrlKey: true });
    expect(useSelection.getState().threadId).toBe("t1");
  });
});

describe("browser tab (no window.m4code)", () => {
  beforeEach(() => {
    markDesktop(false);
    setThreads(
      thread("a", { createdAt: 1 }),
      thread("b", { createdAt: 2 }),
      thread("c", { createdAt: 3, closedAt: 100 }),
    );
    useSelection.setState({ threadId: "a" });
  });

  it("does not fire the desktop-only chords or take their keys", () => {
    const chords: KeyboardEventInit[] = [
      { key: "t", code: "KeyT", ctrlKey: true },
      { key: "w", code: "KeyW", ctrlKey: true },
      { key: "T", code: "KeyT", ctrlKey: true, shiftKey: true },
      { key: "1", code: "Digit1", ctrlKey: true },
      { key: "Tab", code: "Tab", ctrlKey: true },
    ];
    for (const init of chords) {
      expect(press(init).defaultPrevented).toBe(false);
    }
    expect(mocks.startNewSession).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(mocks.triageThread).not.toHaveBeenCalled();
    expect(useAppStore.getState().threads["a"]?.closedAt).toBeNull();
    expect(useAppStore.getState().threads["c"]?.closedAt).toBe(100);
    expect(useSelection.getState().threadId).toBe("a");
  });

  it("keeps the cross-platform chords", () => {
    const newSession = press({ key: "n", code: "KeyN", ctrlKey: true, altKey: true });
    expect(mocks.startNewSession).toHaveBeenCalledWith(null);
    expect(newSession.defaultPrevented).toBe(true);

    // Live order is newest first: b, a.
    const next = press({ key: "ArrowDown", code: "ArrowDown", ctrlKey: true, altKey: true });
    expect(useSelection.getState().threadId).toBe("b");
    expect(next.defaultPrevented).toBe(true);

    const previous = press({ key: "ArrowUp", code: "ArrowUp", ctrlKey: true, altKey: true });
    expect(useSelection.getState().threadId).toBe("a");
    expect(previous.defaultPrevented).toBe(true);
  });
});
