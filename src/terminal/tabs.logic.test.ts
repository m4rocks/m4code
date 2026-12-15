import { describe, expect, it } from "vite-plus/test";

import { createTerminalTabs } from "./tabs.logic";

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

  it("hands the keyboard to the tab that takes the active tab's place", () => {
    const tabs = createTerminalTabs();
    const { add, close, takeFocus } = tabs.getState();
    const first = add("session", "/repo");
    const second = add("session", "/repo");

    close(second);

    expect(takeFocus(first)).toBe(true);
    expect(takeFocus(first)).toBe(false);
  });

  it("ignores an exit for a terminal no tab owns", () => {
    const tabs = createTerminalTabs();
    const { add, exit } = tabs.getState();
    const only = add("session", "/repo");

    exit("pty-unknown");

    expect(tabs.getState().scopes.session?.tabs.map((tab) => tab.key)).toEqual([only]);
  });
});
