import { afterEach, describe, expect, it } from "vite-plus/test";

import { toggleTerminal, useTerminals } from "@/terminal/tabs.logic";

import {
  DEFAULT_LAYOUT,
  fitsBeside,
  hidesLeft,
  loadSizes,
  sameSplitPane,
  saveSizes,
  syncPanel,
  useShellLayout,
  withoutCollapsed,
} from "./layout";

afterEach(() => {
  useShellLayout.setState(DEFAULT_LAYOUT);
  localStorage.clear();
});

describe("fitting beside the conversation", () => {
  it("docks a pane while the conversation keeps its minimum, and overlays it past that", () => {
    expect(fitsBeside(1280, 240, 256)).toBe(true);
    expect(fitsBeside(900, 240, 256)).toBe(false);
    expect(fitsBeside(900, 0, 256)).toBe(true);
    expect(fitsBeside(1100, 240, 520)).toBe(false);
  });
});

describe("remembered sizes", () => {
  it("round-trips a group's sizes", () => {
    saveSizes("columns", { left: 25, center: 50, right: 25 });
    expect(loadSizes("columns")).toEqual({ left: 25, center: 50, right: 25 });
    expect(loadSizes("rows")).toBeUndefined();
  });

  it("keeps a collapsed pane out of the sizes", () => {
    // A hidden pane reports 0; remembering that would restore it closed although the layout says it is open.
    expect(withoutCollapsed({ left: 0, center: 70, right: 30 })).toEqual({ center: 70, right: 30 });
  });
});

describe("hiding a pane", () => {
  function pane() {
    const calls: string[] = [];
    return {
      calls,
      collapse: () => calls.push("collapse"),
      expand: () => calls.push("expand"),
    };
  }

  it("collapses a hidden pane and expands a shown one", () => {
    const terminal = pane();
    syncPanel(terminal, false);
    syncPanel(terminal, true);
    expect(terminal.calls).toEqual(["collapse", "expand"]);
  });

  it("does nothing before the panel's handle exists", () => {
    expect(() => syncPanel(null, false)).not.toThrow();
  });
});

describe("the layout flags", () => {
  it("toggles the panes and remembers them for the next start", () => {
    useShellLayout.getState().toggleRight();
    expect(useShellLayout.getState().rightOpen).toBe(false);
    const stored = localStorage.getItem("m4code.shell.layout") ?? "";
    expect(JSON.parse(stored)).toMatchObject({ rightOpen: false, leftOpen: true });
  });
});

describe("universal split pane", () => {
  it("switches between editor, github, and subagent panes and toggles the same target closed", () => {
    useShellLayout.getState().toggleSplit({ kind: "github", cwd: "/repo" });
    expect(useShellLayout.getState().split).toEqual({ kind: "github", cwd: "/repo" });

    // Switching straight to a subagent replaces GitHub without closing first.
    useShellLayout.getState().toggleSplit({ kind: "subagent", threadId: "sub-1" });
    expect(useShellLayout.getState().split).toEqual({ kind: "subagent", threadId: "sub-1" });

    // Switching to another subagent replaces the first.
    useShellLayout.getState().toggleSplit({ kind: "subagent", threadId: "sub-2" });
    expect(useShellLayout.getState().split).toEqual({ kind: "subagent", threadId: "sub-2" });

    // Toggling the same subagent closes the split pane.
    useShellLayout.getState().toggleSplit({ kind: "subagent", threadId: "sub-2" });
    expect(useShellLayout.getState().split).toBeNull();
  });

  it("only persists editor mode, leaving ephemeral github and subagent panes out of storage", () => {
    useShellLayout.getState().openSplit({ kind: "editor" });
    expect(JSON.parse(localStorage.getItem("m4code.shell.layout") ?? "{}").split).toEqual({ kind: "editor" });

    useShellLayout.getState().openSplit({ kind: "subagent", threadId: "sub-1" });
    expect(JSON.parse(localStorage.getItem("m4code.shell.layout") ?? "{}").split).toBeNull();
  });

  it("only hides the left sidebar for panes that opt into it", () => {
    expect(hidesLeft({ kind: "editor" })).toBe(true);
    expect(hidesLeft({ kind: "github", cwd: "/repo" })).toBe(false);
    expect(hidesLeft({ kind: "subagent", threadId: "sub-1" })).toBe(false);
    expect(sameSplitPane({ kind: "editor" }, { kind: "editor" })).toBe(true);
  });

  it("closes the split pane when the right sidebar toggle is pressed, and keeps left toggleable for github/subagent", () => {
    useShellLayout.setState({ leftOpen: false, rightOpen: false, split: { kind: "editor" } });
    useShellLayout.getState().toggleLeft();
    expect(useShellLayout.getState()).toMatchObject({ split: null, leftOpen: true, rightOpen: false });

    useShellLayout.setState({ leftOpen: true, rightOpen: false, split: { kind: "github", cwd: "/repo" } });
    useShellLayout.getState().toggleLeft();
    expect(useShellLayout.getState()).toMatchObject({ split: { kind: "github", cwd: "/repo" }, leftOpen: false });

    useShellLayout.getState().toggleRight();
    expect(useShellLayout.getState()).toMatchObject({ split: null, rightOpen: true });
  });

  it("keeps the split pane open when the shell is toggled", () => {
    useShellLayout.setState({ split: { kind: "editor" } });
    toggleTerminal();
    expect(useShellLayout.getState().split).toEqual({ kind: "editor" });
    useTerminals.getState().reset();
  });
});
