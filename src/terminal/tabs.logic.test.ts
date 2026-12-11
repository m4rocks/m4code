import { describe, expect, it } from "vite-plus/test";

import {
  allTabs,
  createTerminalTabs,
  nextActiveKey,
  nextTitle,
  preferredCwd,
  scopeIn,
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
  const tabsOf = (store: ReturnType<typeof createTerminalTabs>, scope = "s1") => scopeIn(store.getState(), scope);

  it("adds a tab, titles it and activates it", () => {
    const store = createTerminalTabs();
    const first = store.getState().add("s1", "/work/app");
    const second = store.getState().add("s1", "/work/app");
    expect(tabsOf(store).tabs.map((open) => open.title)).toEqual(["Terminal 1", "Terminal 2"]);
    expect(tabsOf(store).activeKey).toBe(second);
    expect(first).not.toBe(second);
  });

  it("keeps each session's tabs apart", () => {
    const store = createTerminalTabs();
    const one = store.getState().add("s1", "/work/one");
    const two = store.getState().add("s2", "/work/two");
    expect(tabsOf(store, "s1")).toMatchObject({ activeKey: one, tabs: [{ cwd: "/work/one", title: "Terminal 1" }] });
    expect(tabsOf(store, "s2")).toMatchObject({ activeKey: two, tabs: [{ cwd: "/work/two", title: "Terminal 1" }] });
    expect(allTabs(store.getState())).toHaveLength(2);

    store.getState().close(one);
    expect(tabsOf(store, "s1").tabs).toHaveLength(0);
    expect(tabsOf(store, "s2").tabs).toHaveLength(1);
  });

  it("opens and closes each session's pane on its own", () => {
    const store = createTerminalTabs();
    store.getState().toggle("s1");
    expect(store.getState().open).toEqual({ s1: true });
    store.getState().setOpen("s2", true);
    store.getState().toggle("s1");
    expect(store.getState().open).toEqual({ s2: true });
  });

  it("moves a session's shells into the folder it moved to, and leaves the rest", () => {
    const store = createTerminalTabs();
    const moved = store.getState().add("s1", "/work/app");
    const elsewhere = store.getState().add("s1", "/tmp");
    store.getState().attach(moved, "host-1");
    store.getState().follow({ s1: "/work/app" });

    store.getState().follow({ s1: "/work/app/.worktrees/fix" });
    const tabs = tabsOf(store).tabs;
    // A cleared host id is what makes the xterm open a new shell there.
    expect(tabs.find((tab) => tab.key === moved)).toMatchObject({ cwd: "/work/app/.worktrees/fix", hostId: null });
    expect(tabs.find((tab) => tab.key === elsewhere)?.cwd).toBe("/tmp");
  });

  it("drops a session that is gone, with its shells and its open pane, and keeps one not heard of yet", () => {
    const store = createTerminalTabs();
    store.getState().add("s1", "/work/app");
    store.getState().add("s2", "/work/other");
    store.getState().setOpen("s1", true);
    store.getState().setOpen("s2", true);
    store.getState().follow({ s1: "/work/app" });

    store.getState().follow({});
    expect(Object.keys(store.getState().scopes)).toEqual(["s2"]);
    expect(store.getState().open).toEqual({ s2: true });
  });

  it("hands the keyboard to a tab only once the user asked for it", () => {
    const store = createTerminalTabs();
    const first = store.getState().add("s1", "/work");
    expect(store.getState().takeFocus(first)).toBe(true);
    expect(store.getState().takeFocus(first)).toBe(false);

    const second = store.getState().add("s1", "/work");
    store.getState().takeFocus(second);
    store.getState().activate(first);
    expect(store.getState().takeFocus(second)).toBe(false);
    expect(store.getState().takeFocus(first)).toBe(true);

    // Opening the pane asks for its active tab.
    store.getState().setOpen("s1", true);
    expect(store.getState().takeFocus(first)).toBe(true);
  });

  it("selects the neighbour when the active tab closes", () => {
    const store = createTerminalTabs();
    const first = store.getState().add("s1", "/work");
    const second = store.getState().add("s1", "/work");
    store.getState().activate(first);
    store.getState().close(first);
    expect(tabsOf(store).tabs.map((open) => open.key)).toEqual([second]);
    expect(tabsOf(store).activeKey).toBe(second);
  });

  it("keeps the active tab when another one closes", () => {
    const store = createTerminalTabs();
    const first = store.getState().add("s1", "/work");
    store.getState().add("s1", "/work");
    store.getState().close(first);
    expect(tabsOf(store).activeKey).toBe(tabsOf(store).tabs[0]?.key);
  });

  it("records the host id and the exit code", () => {
    const store = createTerminalTabs();
    const key = store.getState().add("s1", "/work");
    store.getState().attach(key, "host-1");
    expect(tabsOf(store).tabs[0]?.hostId).toBe("host-1");
    store.getState().exit("host-1", 3);
    expect(tabsOf(store).tabs[0]?.exitCode).toBe(3);
    expect(tabsOf(store).tabs[0]?.ended).toBe(true);
  });

  it("marks a shell that ended without a code as ended", () => {
    const store = createTerminalTabs();
    const key = store.getState().add("s1", "/work");
    store.getState().attach(key, "host-1");
    expect(tabsOf(store).tabs[0]?.ended).toBe(false);
    store.getState().exit("host-1", null);
    expect(tabsOf(store).tabs[0]?.ended).toBe(true);
    expect(tabsOf(store).tabs[0]?.exitCode).toBeNull();
  });

  it("ignores a close for an unknown key", () => {
    const store = createTerminalTabs();
    store.getState().add("s1", "/work");
    store.getState().close("nope");
    expect(tabsOf(store).tabs).toHaveLength(1);
  });

  it("empties itself on reset", () => {
    const store = createTerminalTabs();
    const key = store.getState().add("s1", "/work");
    store.getState().attach(key, "host-1");
    store.getState().setOpen("s1", true);
    store.getState().reset();
    expect(store.getState()).toMatchObject({ scopes: {}, open: {} });
  });
});
