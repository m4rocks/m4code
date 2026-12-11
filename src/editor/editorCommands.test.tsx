import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { runCommand } from "@/shell/commands/registry";
import { useShellLayout } from "@/shell/layout";

import { EditorEmptyState } from "./EditorEmptyState";
import { closeFocusedTab } from "./editorCommands";
import { useEditor } from "./editorStore";
import { QuickOpen } from "./QuickOpen";

beforeEach(() => {
  useEditor.setState({ tabs: [], active: 0, drafts: {}, closing: null, quickOpen: false });
  useShellLayout.setState({ split: null });
});

afterEach(cleanup);

describe("editor commands", () => {
  it("opens the editor and the file finder together", () => {
    runCommand("editor.quickOpen");
    expect(useShellLayout.getState().split).toEqual({ kind: "editor" });
    expect(useEditor.getState().quickOpen).toBe(true);
  });

  it("closes the front tab only while the pane has focus", () => {
    useEditor.getState().open({ kind: "diff", cwd: "/repo" });

    runCommand("editor.closeTab");
    expect(useEditor.getState().tabs).toHaveLength(1);

    const pane = document.createElement("div");
    pane.setAttribute("data-editor-pane", "");
    const button = document.createElement("button");
    pane.appendChild(button);
    document.body.appendChild(pane);
    button.focus();

    runCommand("editor.closeTab");
    expect(useEditor.getState().tabs).toHaveLength(0);
    pane.remove();
  });
});

describe("EditorEmptyState", () => {
  it("names the shortcut and opens the finder from its button", () => {
    render(<EditorEmptyState />);
    expect(screen.getByText(/Open a file with/)).toBeTruthy();
    screen.getByRole("button", { name: "Open a file" }).click();
    expect(useEditor.getState().quickOpen).toBe(true);
  });
});

describe("QuickOpen", () => {
  it("explains the search while the query is empty", () => {
    useEditor.setState({ quickOpen: true });
    render(<QuickOpen root="/repo" />);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Type part of a file name.")).toBeTruthy();
  });

  it("asks for a session when there is no folder to search", () => {
    useEditor.setState({ quickOpen: true });
    render(<QuickOpen root={null} />);
    expect(screen.getByText(/Open a session first/)).toBeTruthy();
  });
});

describe("closeFocusedTab", () => {
  it("asks instead of dropping the text of a dirty tab", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    useEditor.getState().setDraft("/repo/a.ts", "half typed");

    const pane = document.createElement("div");
    pane.setAttribute("data-editor-pane", "");
    const button = document.createElement("button");
    pane.appendChild(button);
    document.body.appendChild(pane);
    button.focus();

    runCommand("editor.closeTab");
    expect(useEditor.getState().tabs).toHaveLength(1);
    expect(useEditor.getState().closing).toBe(0);

    useEditor.getState().confirmClose();
    expect(useEditor.getState().tabs).toHaveLength(0);
    expect(useEditor.getState().drafts).toEqual({});
    pane.remove();
  });

  it("does nothing without a pane on screen", () => {
    useEditor.getState().open({ kind: "file", path: "/repo/a.ts" });
    closeFocusedTab();
    expect(useEditor.getState().tabs).toHaveLength(1);
  });
});
