import { describe, expect, it } from "vite-plus/test";

import { createTerminalTabs, HOME_SCOPE } from "./tabs.logic";

describe("terminal tabs", () => {
  it("closes the tab whose shell exits, activating the tab that took its place", () => {
    const tabs = createTerminalTabs();
    const { add, attach, exit } = tabs.getState();
    const first = add("session", "/repo");
    const second = add("session", "/repo");
    attach(first, "pty-1");
    attach(second, "pty-2");

    exit("pty-2");

    expect(tabs.getState().scopes.session?.tabs.map((tab) => tab.key)).toEqual([first]);
    expect(tabs.getState().scopes.session?.activeKey).toBe(first);

    exit("pty-1");

    expect(tabs.getState().scopes.session).toEqual({ tabs: [], activeKey: null });
  });

  it("keeps the tab, ended, when its shell is lost with the connection", () => {
    const tabs = createTerminalTabs();
    const { add, attach, disconnect } = tabs.getState();
    const only = add("session", "/repo");
    attach(only, "pty-1");

    disconnect("pty-1");

    expect(tabs.getState().scopes.session?.tabs).toEqual([expect.objectContaining({ key: only, ended: true })]);
    expect(tabs.getState().scopes.session?.activeKey).toBe(only);
  });

  it("puts a new shell in the place of one that was lost", () => {
    const tabs = createTerminalTabs();
    const { add, attach, disconnect, restart } = tabs.getState();
    const lost = add("session", "/repo");
    add("session", "/other");
    attach(lost, "pty-1");
    disconnect("pty-1");
    restart(lost);
    const [first, second] = tabs.getState().scopes.session!.tabs;
    expect(first).toMatchObject({ cwd: "/repo", ended: false, hostId: null });
    expect(first!.key).not.toBe(lost);
    expect(second!.cwd).toBe("/other");
  });

  it("hands the keyboard to the tab that takes the active tab's place", () => {
    const tabs = createTerminalTabs();
    const { add, close, setOpen, takeFocus } = tabs.getState();
    const first = add(HOME_SCOPE, "/repo");
    const second = add(HOME_SCOPE, "/repo");
    setOpen(HOME_SCOPE, true);

    close(second);

    expect(takeFocus(first)).toBe(true);
    expect(takeFocus(first)).toBe(false);
  });

  it("leaves no stale focus behind when a background tab closes", () => {
    const tabs = createTerminalTabs();
    const { add, close, takeFocus } = tabs.getState();
    const first = add("session", "/repo");
    const second = add("session", "/repo");
    expect(takeFocus(second)).toBe(true);

    close(second);

    expect(takeFocus(first)).toBe(false);
  });

  it("closes every terminal for an archived session and keeps other shells alive", () => {
    const tabs = createTerminalTabs();
    const { add, follow } = tabs.getState();
    add("session", "/repo");
    add("session", "/repo");
    const other = add("other", "/repo");
    follow({ session: null, other: "/repo" });
    expect(tabs.getState().scopes.session).toBeUndefined();
    expect(tabs.getState().scopes.other?.tabs[0]?.key).toBe(other);
  });

  it("un-ends a tab when its session moves folder", () => {
    const tabs = createTerminalTabs();
    const { add, attach, disconnect, follow } = tabs.getState();
    const only = add("session", "/repo");
    attach(only, "pty-1");
    follow({ session: "/repo" });
    disconnect("pty-1");
    expect(tabs.getState().scopes.session?.tabs[0]?.ended).toBe(true);

    follow({ session: "/other" });

    expect(tabs.getState().scopes.session?.tabs[0]).toMatchObject({ key: only, cwd: "/other", ended: false });
    expect(tabs.getState().scopes.session?.tabs[0]?.hostId).toBeNull();
  });

  it("ignores an exit for a terminal no tab owns", () => {
    const tabs = createTerminalTabs();
    const { add, exit } = tabs.getState();
    const only = add("session", "/repo");

    exit("pty-unknown");

    expect(tabs.getState().scopes.session?.tabs.map((tab) => tab.key)).toEqual([only]);
  });
});
