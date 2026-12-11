import { describe, expect, it } from "vite-plus/test";

import {
  createTerminalTabs,
  nextActiveKey,
  nextTitle,
  preferredCwd,
  tabForHost,
  type TerminalTab,
} from "./tabs.logic";

function tab(key: string, overrides: Partial<TerminalTab> = {}): TerminalTab {
  return { key, hostId: null, title: key, cwd: "/work", exitCode: null, ended: false, ...overrides };
}

describe("nextTitle", () => {
  it("starts at one", () => {
    expect(nextTitle([])).toBe("Terminal 1");
  });

  it("fills the lowest gap", () => {
    expect(nextTitle(["Terminal 1", "Terminal 3"])).toBe("Terminal 2");
  });

  it("goes past the highest when nothing is free", () => {
    expect(nextTitle(["Terminal 1", "Terminal 2"])).toBe("Terminal 3");
  });
});

describe("preferredCwd", () => {
  it("prefers the selected session's folder", () => {
    expect(
      preferredCwd({ threadCwd: "/work/app", projects: [{ path: "/work/other" }], home: "/home/me" }),
    ).toBe("/work/app");
  });

  it("falls back to the first project with a path", () => {
    expect(
      preferredCwd({ threadCwd: null, projects: [{ path: "" }, { path: "/work/other" }], home: "/home/me" }),
    ).toBe("/work/other");
  });

  it("falls back to home", () => {
    expect(preferredCwd({ threadCwd: null, projects: [], home: "/home/me" })).toBe("/home/me");
  });

  it("has nothing to offer before the host answers", () => {
    expect(preferredCwd({ threadCwd: null, projects: [], home: null })).toBeNull();
    expect(preferredCwd({ threadCwd: null, projects: [{ path: "" }], home: "" })).toBeNull();
  });
});

describe("nextActiveKey", () => {
  const tabs = [tab("a"), tab("b"), tab("c")];

  it("selects the right neighbour", () => {
    expect(nextActiveKey([tabs[1], tabs[2]], 0)).toBe("b");
  });

  it("selects the left neighbour when the last one closed", () => {
    expect(nextActiveKey([tabs[0], tabs[1]], 2)).toBe("b");
  });

  it("selects nothing when the last tab closed", () => {
    expect(nextActiveKey([], 0)).toBeNull();
  });

  it("clamps an index past the end", () => {
    expect(nextActiveKey([tabs[0]], 7)).toBe("a");
  });
});

describe("tabForHost", () => {
  it("finds the tab by host id", () => {
    const tabs = [tab("a"), tab("b", { hostId: "host-2" })];
    expect(tabForHost(tabs, "host-2")?.key).toBe("b");
    expect(tabForHost(tabs, "host-9")).toBeUndefined();
  });
});

describe("the tab store", () => {
  it("adds a tab, titles it and activates it", () => {
    const store = createTerminalTabs();
    const first = store.getState().add("/work/app");
    const second = store.getState().add("/work/app");
    const state = store.getState();
    expect(state.tabs.map((open) => open.title)).toEqual(["Terminal 1", "Terminal 2"]);
    expect(state.activeKey).toBe(second);
    expect(first).not.toBe(second);
  });

  it("selects the neighbour when the active tab closes", () => {
    const store = createTerminalTabs();
    const first = store.getState().add("/work");
    const second = store.getState().add("/work");
    store.getState().activate(first);
    store.getState().close(first);
    expect(store.getState().tabs.map((open) => open.key)).toEqual([second]);
    expect(store.getState().activeKey).toBe(second);
  });

  it("keeps the active tab when another one closes", () => {
    const store = createTerminalTabs();
    const first = store.getState().add("/work");
    store.getState().add("/work");
    store.getState().close(first);
    expect(store.getState().activeKey).toBe(store.getState().tabs[0]?.key);
  });

  it("records the host id and the exit code", () => {
    const store = createTerminalTabs();
    const key = store.getState().add("/work");
    store.getState().attach(key, "host-1");
    expect(store.getState().tabs[0]?.hostId).toBe("host-1");
    store.getState().exit("host-1", 3);
    expect(store.getState().tabs[0]?.exitCode).toBe(3);
    expect(store.getState().tabs[0]?.ended).toBe(true);
  });

  it("marks a shell that ended without a code as ended", () => {
    const store = createTerminalTabs();
    const key = store.getState().add("/work");
    store.getState().attach(key, "host-1");
    expect(store.getState().tabs[0]?.ended).toBe(false);
    store.getState().exit("host-1", null);
    expect(store.getState().tabs[0]?.ended).toBe(true);
    expect(store.getState().tabs[0]?.exitCode).toBeNull();
  });

  it("ignores a close for an unknown key", () => {
    const store = createTerminalTabs();
    store.getState().add("/work");
    store.getState().close("nope");
    expect(store.getState().tabs).toHaveLength(1);
  });

  it("empties itself on reset", () => {
    const store = createTerminalTabs();
    const key = store.getState().add("/work");
    store.getState().attach(key, "host-1");
    store.getState().reset();
    expect(store.getState()).toMatchObject({ tabs: [], activeKey: null });
  });
});
