import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { act, Fragment, StrictMode, useState } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { useNarrow, useWindowMinWidth } from "@/hooks/useMediaQuery";
import { toggleTerminal, useTerminals } from "@/terminal/tabs.logic";

import {
  CHAT_MIN_WIDTH,
  DEFAULT_LAYOUT,
  RAIL_WIDTH,
  loadWidth,
  saveSizes,
  splitMinWidth,
  useColumnWidths,
  useShellLayout,
  type SplitPane,
} from "./layout";

import { PaneLayout } from "./PaneLayout";
import "@/ui/theme.css";

/**
 * The layout must never rebuild its tree: a pane that appears or disappears takes the conversation, the split pane
 * and the terminal with it, and all of them keep state worth more than a redraw. This runs in a real browser because
 * the panels measure themselves: without real sizes, collapsing one never settles.
 */

beforeAll(() => {
  // React only wraps state updates in `act` when the environment says it is a test.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.dispatchEvent(new StorageEvent("storage", { key: "m4code.shell.sizes" }));
  window.dispatchEvent(new StorageEvent("storage", { key: "m4code.shell.widths" }));
  useShellLayout.setState(DEFAULT_LAYOUT);
  useTerminals.getState().reset();
});

function Draft() {
  const [text, setText] = useState("");
  return (
    <textarea
      aria-label="Draft"
      value={text}
      onChange={(event) => {
        setText(event.target.value);
      }}
    />
  );
}

/** The layout as the window hands it over: any split pane uses the single split slot. */
function Window() {
  return (
    <PaneLayout
      left={<p>sessions</p>}
      main={<Draft />}
      right={<p>context</p>}
      split={<p>split</p>}
      bottom={<p>shell</p>}
    />
  );
}

function renderLayout() {
  const frame = document.createElement("div");
  Object.assign(frame.style, { display: "flex", width: "1200px", height: "820px" });
  document.body.replaceChildren(frame);
  return render(<Window />, { container: frame });
}

/** The shell's side of the rail: the session list folds into the rail when its pane needs the room. */
function RailWindow() {
  const narrow = useNarrow();
  const split = useShellLayout((state) => state.split);
  const leftOpen = useShellLayout((state) => state.leftOpen);
  const splitRail = useShellLayout((state) => state.splitRail);
  useColumnWidths();
  const splitMin = splitMinWidth(split);
  const leftFullWidth = !narrow && leftOpen ? loadWidth("left") : 0;
  const fitsFullUnderSplit = useWindowMinWidth(leftFullWidth + splitMin + CHAT_MIN_WIDTH);
  const fitsRailUnderSplit = useWindowMinWidth(RAIL_WIDTH + splitMin + CHAT_MIN_WIDTH);
  const splitPaneActive = split !== null;
  const windowRail = splitPaneActive && !narrow && leftOpen && !fitsFullUnderSplit && fitsRailUnderSplit;
  const railShown = splitPaneActive && !narrow && leftOpen && (windowRail || splitRail);
  return (
    <PaneLayout
      left={<p>sessions</p>}
      rail={railShown ? <div className="shrink-0" style={{ width: RAIL_WIDTH }}>rail</div> : null}
      main={<Draft />}
      right={<p>context</p>}
      split={<p>split</p>}
      bottom={<p>shell</p>}
    />
  );
}

function renderRailLayout(split: SplitPane, leftOpen = true, wrapper: typeof StrictMode | typeof Fragment = Fragment) {
  useShellLayout.setState({ ...DEFAULT_LAYOUT, split, leftOpen, splitRail: false });
  const frame = document.createElement("div");
  Object.assign(frame.style, { display: "flex", width: "1200px", height: "820px" });
  document.body.replaceChildren(frame);
  const Wrapper = wrapper;
  return render(<Wrapper><RailWindow /></Wrapper>, { container: frame });
}

function splitSeparator(): HTMLElement {
  const separator = document.querySelector<HTMLElement>("#chat-split [data-separator]");
  if (separator === null) throw new Error("No chat-split separator");
  return separator;
}

function nudgeSplit(key: "ArrowLeft" | "ArrowRight", times: number) {
  const separator = splitSeparator();
  for (let index = 0; index < times; index++) {
    act(() => {
      fireEvent.keyDown(separator, { key });
    });
  }
}

function chatWidth(): number {
  return document.getElementById("main")?.getBoundingClientRect().width ?? 0;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

function panelCount(): number {
  return document.querySelectorAll('[data-slot="resizable-panel"]').length;
}

describe("PaneLayout", () => {
  it("keeps the conversation's draft and its element across toggles and split pane switches", () => {
    renderLayout();
    const draft = screen.getByLabelText<HTMLTextAreaElement>("Draft");
    fireEvent.change(draft, { target: { value: "half a sentence" } });

    act(() => toggleTerminal());
    act(() => useShellLayout.getState().toggleSplit({ kind: "editor" }));
    act(() => useShellLayout.getState().openSplit({ kind: "github", cwd: "/repo" }));
    act(() => useShellLayout.getState().openSplit({ kind: "subagent", threadId: "sub-1" }));
    act(() => useShellLayout.getState().toggleLeft());

    expect(screen.getByLabelText("Draft")).toBe(draft);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Draft").value).toBe("half a sentence");
  });

  it("hides the terminal and the split pane without unmounting them", () => {
    renderLayout();
    expect(useTerminals.getState().open).toEqual({});
    expect(useShellLayout.getState().split).toBe(null);

    // Still in the tree, so xterms, tabs and undo history survive the pane being hidden.
    expect(screen.getByText("shell")).toBeDefined();
    expect(screen.getByText("split")).toBeDefined();
    expect(screen.getByText("context")).toBeDefined();
  });

  it("draws the same panels whatever is visible", () => {
    renderLayout();
    const before = panelCount();
    expect(before).toBe(7);

    act(() => useShellLayout.getState().toggleLeft());
    act(() => useShellLayout.getState().toggleRight());
    act(() => toggleTerminal());
    act(() => useShellLayout.getState().toggleSplit({ kind: "editor" }));
    act(() => useShellLayout.getState().openSplit({ kind: "github", cwd: "/repo" }));

    expect(panelCount()).toBe(before);
    expect(screen.getByText("sessions")).toBeDefined();
    expect(screen.getByText("context")).toBeDefined();
  });

  it("locks a hidden pane and its separator, so its edge cannot be dragged open", () => {
    renderLayout();
    const locked = () =>
      ["left", "split", "right", "terminal"].filter((id) => document.getElementById(id)?.hasAttribute("data-disabled"));
    const lockedSeparators = () => document.querySelectorAll('[data-separator][aria-disabled="true"]').length;

    expect(locked()).toEqual(["split", "terminal"]);
    expect(lockedSeparators()).toBe(2);

    act(() => toggleTerminal());
    act(() => useShellLayout.getState().toggleLeft());

    expect(locked()).toEqual(["left", "split"]);
    expect(lockedSeparators()).toBe(2);
  });

  const splitPanes: Array<[string, SplitPane]> = [
    ["GitHub", { kind: "github", cwd: "/repo" }],
    ["a subagent", { kind: "subagent", threadId: "sub-1" }],
    ["the editor", { kind: "editor" }],
    ["architecture", { kind: "architecture" }],
  ];
  for (const [name, split] of splitPanes) {
    it(`folds the session list when extending ${name} squeezes the chat to its minimum, and reopens it when narrowed`, async () => {
      saveSizes("chat-split", { main: 58, split: 42 });
      renderRailLayout(split);
      await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);

      expect(useShellLayout.getState().splitRail).toBe(false);
      expect(screen.queryByText("rail")).toBeNull();
      expect(screen.getByText("sessions")).toBeDefined();

      nudgeSplit("ArrowLeft", 8);

      await expect.poll(() => useShellLayout.getState().splitRail).toBe(true);
      await expect.poll(() => screen.queryByText("rail")).not.toBeNull();
      await expect.poll(() => chatWidth()).toBeGreaterThanOrEqual(CHAT_MIN_WIDTH - 1);
      await expect.poll(() => document.getElementById("left")?.getBoundingClientRect().width ?? 0).toBeLessThan(1);

      // Narrowing the pane gives the chat its room back and the session list returns.
      nudgeSplit("ArrowRight", 2);
      await expect.poll(() => useShellLayout.getState().splitRail).toBe(false);
      await expect.poll(() => screen.queryByText("rail")).toBeNull();
      expect(document.getElementById("left")?.getBoundingClientRect().width ?? 0).toBeGreaterThan(100);
    });
  }

  for (const [name, split] of [
    ["a subagent", { kind: "subagent", threadId: "sub-1" }],
    ["the editor", { kind: "editor" }],
  ] as Array<[string, SplitPane]>) {
    it(`folds the session list when a saved split share starts ${name}'s conversation at its minimum`, async () => {
      saveSizes("chat-split", { main: 35, split: 65 });
      renderRailLayout(split);

      await expect.poll(() => useShellLayout.getState().splitRail).toBe(true);
      expect(screen.queryByText("rail")).not.toBeNull();
      expect(chatWidth()).toBeGreaterThanOrEqual(CHAT_MIN_WIDTH - 1);
    });
  }

  it("does not fold the session list while the user widens it", async () => {
    saveSizes("chat-split", { main: 48, split: 52 });
    renderRailLayout({ kind: "github", cwd: "/repo" });
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    await nextFrame();

    const leftSeparator = document.querySelector<HTMLElement>("#columns [data-separator]");
    if (leftSeparator === null) throw new Error("No columns separator");
    act(() => {
      fireEvent.keyDown(leftSeparator, { key: "ArrowRight" });
    });
    await nextFrame();
    await nextFrame();

    expect(useShellLayout.getState().splitRail).toBe(false);
    expect(screen.queryByText("rail")).toBeNull();
  });

  /** The list's content and the sheet's left edge, each frame until the panes rest. */
  async function watchLeft(move: () => void) {
    const root = document.getElementById("columns")!.parentElement!;
    const sheet = () => Math.round(document.getElementById("rows")!.getBoundingClientRect().left);
    const edges = [sheet()];
    const contents = new Set<number>();
    act(move);
    await expect.poll(() => root.hasAttribute("data-panes-moving"), { interval: 1 }).toBe(true);
    // A frame's callbacks run before its resize observers, which start the motion ahead of the first paint.
    await nextFrame();
    while (root.hasAttribute("data-panes-moving")) {
      await nextFrame();
      if (!root.hasAttribute("data-panes-moving")) break;
      edges.push(sheet());
      contents.add(Math.round(document.querySelector("#left [data-pane-content]")!.getBoundingClientRect().width));
    }
    return { edges, contents: [...contents], end: sheet() };
  }

  it("slides the session list at its full width, and the sheet's edge with it", async () => {
    renderLayout();
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    const full = loadWidth("left");

    const closing = await watchLeft(() => useShellLayout.getState().toggleLeft());
    expect(closing.contents).toEqual([full]);
    expect(closing.edges.some((edge) => edge > 20 && edge < full - 20)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 150));
    const opening = await watchLeft(() => useShellLayout.getState().toggleLeft());
    expect(opening.contents).toEqual([full]);
    expect(opening.edges).toEqual([...opening.edges].sort((a, b) => a - b));
    expect(opening.edges.some((edge) => edge > 20 && edge < full - 20)).toBe(true);
    expect(document.querySelector<HTMLElement>("#left [data-pane-content]")!.style.width).toBe("");
  });

  it("moves the sheet's edge between the session list and its rail without leaving that span", async () => {
    saveSizes("chat-split", { main: 58, split: 42 });
    renderRailLayout({ kind: "github", cwd: "/repo" });
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    const full = loadWidth("left");

    const folding = await watchLeft(() => nudgeSplit("ArrowLeft", 8));
    expect(screen.queryByText("rail")).not.toBeNull();
    expect(folding.edges).toEqual([...folding.edges].sort((a, b) => b - a));
    expect(folding.edges.some((edge) => edge > RAIL_WIDTH + 10 && edge < full - 10)).toBe(true);
    expect(Math.min(...folding.edges)).toBeGreaterThanOrEqual(RAIL_WIDTH);

    const unfolding = await watchLeft(() => nudgeSplit("ArrowRight", 2));
    expect(unfolding.edges).toEqual([...unfolding.edges].sort((a, b) => a - b));
    expect(Math.min(...unfolding.edges)).toBeGreaterThanOrEqual(RAIL_WIDTH);
    expect(unfolding.end).toBe(full);
  });

  it("eases the fold while the split pane's separator is still held", async () => {
    saveSizes("chat-split", { main: 58, split: 42 });
    renderRailLayout({ kind: "github", cwd: "/repo" });
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    await nextFrame();
    const separator = document.querySelector<HTMLElement>("#chat-split [data-separator]")!;
    const box = separator.getBoundingClientRect();
    const at = (x: number) => ({ clientX: x, clientY: box.top + 50, pointerId: 1, isPrimary: true, button: 0, buttons: 1, bubbles: true });
    act(() => void fireEvent.pointerDown(separator, at(box.left + 3)));
    act(() => void fireEvent.pointerMove(separator, at(box.left - 20)));

    const folding = await watchLeft(() => void fireEvent.pointerMove(separator, at(box.left - 400)));
    expect(separator.getAttribute("data-separator")).toBe("active");
    act(() => void fireEvent.pointerUp(separator, at(box.left - 400)));
    expect(folding.edges.some((edge) => edge > RAIL_WIDTH + 10 && edge < loadWidth("left") - 10)).toBe(true);
    expect(folding.end).toBe(RAIL_WIDTH);
  });

  it("still folds the list after StrictMode replays the effects", async () => {
    saveSizes("chat-split", { main: 58, split: 42 });
    renderRailLayout({ kind: "github", cwd: "/repo" }, true, StrictMode);
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    await nextFrame();
    nudgeSplit("ArrowLeft", 8);
    await expect.poll(() => useShellLayout.getState().splitRail).toBe(true);
  });

  it("keeps the closing list at its full width when another pane moves meanwhile", async () => {
    renderLayout();
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    act(() => useShellLayout.getState().toggleLeft());
    await nextFrame();
    const partly = document.getElementById("left")!.getBoundingClientRect().width;
    expect(partly).toBeGreaterThan(1);
    expect(partly).toBeLessThan(loadWidth("left") - 1);
    const { contents } = await watchLeft(() => useShellLayout.setState({ rightOpen: false }));
    expect(contents).toEqual([loadWidth("left")]);
  });

  it("stops counting the panes as moving when the window never draws them", async () => {
    renderLayout();
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    const Observer = window.ResizeObserver;
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    try {
      act(() => useShellLayout.getState().toggleLeft());
      expect(document.querySelector("[data-panes-moving]")).not.toBeNull();
      await expect.poll(() => document.querySelector("[data-panes-moving]"), { timeout: 2000 }).toBeNull();
    } finally {
      window.ResizeObserver = Observer;
    }
  });

  it("saves the settled width when the list is grabbed just beside its separator while it opens", async () => {
    renderLayout();
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    act(() => useShellLayout.getState().toggleLeft());
    await expect.poll(() => document.querySelector("[data-panes-moving]")).toBeNull();
    act(() => useShellLayout.getState().toggleLeft());
    await nextFrame();
    await nextFrame();
    expect(document.querySelector("[data-panes-moving]")).not.toBeNull();
    const center = document.getElementById("center")!;
    const x = center.getBoundingClientRect().left + 3;
    const at = (clientX: number) => ({ clientX, clientY: 300, pointerId: 1, isPrimary: true, button: 0, buttons: 1, bubbles: true });
    act(() => void fireEvent.pointerDown(center, at(x)));
    expect(document.querySelector("#columns > [data-separator]")!.getAttribute("data-separator")).toBe("active");
    await nextFrame();
    expect(document.querySelector("[data-panes-moving]")).toBeNull();
    act(() => void fireEvent.pointerMove(center, at(x + 2)));
    act(() => void fireEvent.pointerUp(center, at(x + 2)));
    await nextFrame();
    expect(Math.abs(loadWidth("left") - document.getElementById("left")!.getBoundingClientRect().width)).toBeLessThanOrEqual(1);
    expect(loadWidth("left")).toBeGreaterThan(250);
  });

  it("keeps easing the fold while an arrow key repeats on the split pane's separator", async () => {
    saveSizes("chat-split", { main: 58, split: 42 });
    renderRailLayout({ kind: "github", cwd: "/repo" });
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);
    const repeat = setInterval(() => nudgeSplit("ArrowLeft", 1), 15);
    const folding = await watchLeft(() => nudgeSplit("ArrowLeft", 8));
    clearInterval(repeat);
    expect(folding.edges.filter((edge) => edge > RAIL_WIDTH + 2 && edge < loadWidth("left") - 2).length).toBeGreaterThan(1);
  });

  it("holds the chat at its minimum even when there is no session list left to fold", async () => {
    renderRailLayout({ kind: "github", cwd: "/repo" }, false);
    await expect.poll(() => chatWidth()).toBeGreaterThan(CHAT_MIN_WIDTH);

    nudgeSplit("ArrowLeft", 10);

    await expect.poll(() => chatWidth()).toBeGreaterThanOrEqual(CHAT_MIN_WIDTH - 1);
    expect(useShellLayout.getState().splitRail).toBe(false);
    expect(screen.queryByText("rail")).toBeNull();
  });

  it("keeps a closed terminal and split pane collapsed on start even when saved sizes exist and initial layout is deferred", async () => {
    saveSizes("rows", { content: 70, terminal: 30 });
    saveSizes("chat-split", { main: 56, split: 44 });

    // As on macOS: the window mounts at 0x0 and gets its real size after the first paint.
    const frame = document.createElement("div");
    Object.assign(frame.style, { display: "flex", width: "0px", height: "0px" });
    document.body.append(frame);
    try {
      render(<Window />, { container: frame });
      await nextFrame();
      Object.assign(frame.style, { width: "1200px", height: "820px" });
      await expect.poll(() => document.getElementById("main")?.getBoundingClientRect().width).toBeGreaterThan(400);
      await nextFrame();

      const size = (id: string) => document.getElementById(id)?.getBoundingClientRect();
      expect(size("terminal")?.height).toBe(0);
      expect(size("split")?.width).toBe(0);
      expect(size("content")?.height).toBe(size("rows")?.height);
      expect(size("content")?.height).toBeGreaterThan(700);
    } finally {
      cleanup();
      frame.remove();
    }
  });
});
