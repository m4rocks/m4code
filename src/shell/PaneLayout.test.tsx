import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { act, useState } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_LAYOUT, useShellLayout } from "./layout";
import { PaneLayout } from "./PaneLayout";

/**
 * The layout must never rebuild its tree: a pane that appears or disappears takes the conversation, the editor
 * and the terminal with it, and all of them keep state worth more than a redraw.
 */

beforeAll(() => {
  // React only wraps state updates in `act` when the environment says it is a test.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  cleanup();
  useShellLayout.setState(DEFAULT_LAYOUT);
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

/** The layout as the window hands it over: editor mode is the same flag that opens the editor pane. */
function Window() {
  const editorOpen = useShellLayout((state) => state.editorOpen);
  return (
    <PaneLayout
      preset={editorOpen ? "editor" : "default"}
      left={<p>sessions</p>}
      main={<Draft />}
      right={<p>context</p>}
      editor={<p>editor</p>}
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
  it("keeps the conversation's draft and its element across a toggle", () => {
    renderLayout();
    const draft = screen.getByLabelText<HTMLTextAreaElement>("Draft");
    fireEvent.change(draft, { target: { value: "half a sentence" } });

    act(() => useShellLayout.getState().toggleTerminal());
    act(() => useShellLayout.getState().toggleEditor());
    act(() => useShellLayout.getState().toggleLeft());

    expect(screen.getByLabelText("Draft")).toBe(draft);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Draft").value).toBe("half a sentence");
  });

  it("hides the terminal and the editor without unmounting them", () => {
    renderLayout();
    expect(useShellLayout.getState().terminalOpen).toBe(false);
    expect(useShellLayout.getState().editorOpen).toBe(false);

    // Still in the tree, so their xterms, tabs and undo history survive the pane being hidden.
    expect(screen.getByText("shell")).toBeDefined();
    expect(screen.getByText("editor")).toBeDefined();
    expect(screen.getByText("context")).toBeDefined();
  });

  it("draws the same panels whatever is visible", () => {
    renderLayout();
    const before = panelCount();
    expect(before).toBe(7);

    act(() => useShellLayout.getState().toggleLeft());
    act(() => useShellLayout.getState().toggleRight());
    act(() => useShellLayout.getState().toggleTerminal());
    act(() => useShellLayout.getState().toggleEditor());

    expect(panelCount()).toBe(before);
    expect(screen.getByText("sessions")).toBeDefined();
    expect(screen.getByText("context")).toBeDefined();
  });
});
