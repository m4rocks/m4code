import { afterEach, describe, expect, it } from "vite-plus/test";

import { toggleTerminal, useTerminals } from "@/terminal/tabs.logic";

import {
  DEFAULT_LAYOUT,
  fitsBeside,
  loadSizes,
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

describe("leaving the editor", () => {
  it("closes the editor and shows the sidebar whose toggle was pressed", () => {
    useShellLayout.setState({ leftOpen: false, rightOpen: false, expanded: "editor" });
    useShellLayout.getState().toggleLeft();
    expect(useShellLayout.getState()).toMatchObject({ expanded: null, leftOpen: true, rightOpen: false });

    useShellLayout.setState({ expanded: "editor" });
    useShellLayout.getState().toggleRight();
    expect(useShellLayout.getState()).toMatchObject({ expanded: null, rightOpen: true });
  });

  it("keeps the editor open when the shell is toggled", () => {
    useShellLayout.setState({ expanded: "editor" });
    toggleTerminal();
    expect(useShellLayout.getState().expanded).toBe("editor");
    useTerminals.getState().reset();
  });
});
