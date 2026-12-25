import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { act, useState } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { DEFAULT_LAYOUT, saveSizes, useShellLayout } from "./layout";
import { toggleTerminal, useTerminals } from "@/terminal/tabs.logic";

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

  it("animates only the outer columns group when a side column toggles, leaving the panes in the sheet untouched", () => {
    renderLayout();
    const columns = document.getElementById("columns");
    const chatSplit = document.getElementById("chat-split");
    expect(columns).not.toBeNull();
    expect(chatSplit).not.toBeNull();

    act(() => useShellLayout.getState().toggleLeft());

    expect(columns?.hasAttribute("data-panes-moving")).toBe(true);
    expect(chatSplit?.hasAttribute("data-panes-moving")).toBe(false);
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
