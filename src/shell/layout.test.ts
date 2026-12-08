import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_LAYOUT,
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
    useShellLayout.getState().toggleTerminal();
    expect(useShellLayout.getState().terminalOpen).toBe(true);
    const stored = localStorage.getItem("m4code.shell.layout") ?? "";
    expect(JSON.parse(stored)).toMatchObject({ terminalOpen: true, leftOpen: true });
  });
});
