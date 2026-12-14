import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { act, useState } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { DEFAULT_LAYOUT, saveSizes, useShellLayout } from "./layout";
import { toggleTerminal, useTerminals } from "@/terminal/tabs.logic";

import { PaneLayout } from "./PaneLayout";

/**
 * The layout must never rebuild its tree: a pane that appears or disappears takes the conversation, the split pane
 * and the terminal with it, and all of them keep state worth more than a redraw.
 */

beforeAll(() => {
  // React only wraps state updates in `act` when the environment says it is a test.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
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
  return render(<Window />);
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
    expect(before).toBe(8);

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

  it("animates only the outer columns group when the left sidebar toggles, leaving the right column untouched", () => {
    renderLayout();
    const columns = document.getElementById("columns");
    const contentSplit = document.getElementById("content-split");
    expect(columns).not.toBeNull();
    expect(contentSplit).not.toBeNull();

    act(() => useShellLayout.getState().toggleLeft());

    expect(columns?.hasAttribute("data-panes-moving")).toBe(true);
    expect(contentSplit?.hasAttribute("data-panes-moving")).toBe(false);
  });

  it("keeps a closed terminal and split pane collapsed on start even when saved sizes exist and initial layout is deferred", () => {
    saveSizes("rows", { content: 70, terminal: 30 });
    saveSizes("chat-split", { main: 56, split: 44 });

    const observers: { cb: ResizeObserverCallback; targets: Element[] }[] = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class StubResizeObserver {
      private entry: { cb: ResizeObserverCallback; targets: Element[] };
      constructor(cb: ResizeObserverCallback) {
        this.entry = { cb, targets: [] };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;

    let size = 0;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => size });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => size });
    HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: size,
        bottom: size,
        width: size,
        height: size,
        toJSON: () => ({}),
      } as DOMRect;
    };

    try {
      renderLayout();
      // Simulate macOS WKWebView: mount occurs at 0x0, then the window gets its real size and ResizeObserver fires.
      size = 820;
      act(() => {
        for (const { cb, targets } of observers) {
          const entries = targets.map(
            (target) =>
              ({
                target,
                borderBoxSize: [{ inlineSize: size, blockSize: size }],
                contentBoxSize: [{ inlineSize: size, blockSize: size }],
                contentRect: target.getBoundingClientRect(),
              }) as unknown as ResizeObserverEntry,
          );
          cb(entries, {} as ResizeObserver);
        }
      });

      const terminal = document.getElementById("terminal");
      const content = document.getElementById("content");
      const split = document.getElementById("split");
      const main = document.getElementById("main");
      expect(Number(terminal?.style.flexGrow ?? 0)).toBe(0);
      expect(Number(content?.style.flexGrow ?? 0)).toBeCloseTo(1, 2);
      expect(Number(split?.style.flexGrow ?? 0)).toBe(0);
      expect(Number(main?.style.flexGrow ?? 0)).toBeCloseTo(1, 2);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
      if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origOffsetWidth);
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetHeight);
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });
});
