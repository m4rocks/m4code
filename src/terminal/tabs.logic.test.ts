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

  it("ignores an exit for a terminal no tab owns", () => {
    const tabs = createTerminalTabs();
    const { add, exit } = tabs.getState();
    const only = add("session", "/repo");

    exit("pty-unknown");

    expect(tabs.getState().scopes.session?.tabs.map((tab) => tab.key)).toEqual([only]);
  });
});
