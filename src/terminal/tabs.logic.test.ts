import { beforeEach, describe, expect, it } from "vite-plus/test";

import { createTerminalTabs, HOME_SCOPE, surfaceKeyOf } from "./tabs.logic";

describe("terminal tabs", () => {
  it("closes the tab whose shell exits, activating the tab that took its place", () => {
    const tabs = createTerminalTabs();
    const { add, attach, exit } = tabs.getState();
    const first = add("session", "/repo", null);
    const second = add("session", "/repo", null);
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
    const only = add("session", "/repo", null);
    attach(only, "pty-1");

    disconnect("pty-1");

    expect(tabs.getState().scopes.session?.tabs).toEqual([expect.objectContaining({ key: only, ended: true })]);
    expect(tabs.getState().scopes.session?.activeKey).toBe(only);
  });

  it("puts a new shell in the place of one that was lost", () => {
    const tabs = createTerminalTabs();
    const { add, attach, disconnect, restart } = tabs.getState();
    const lost = add("session", "/repo", null);
    add("session", "/other", null);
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
    const first = add(HOME_SCOPE, "/repo", null);
    const second = add(HOME_SCOPE, "/repo", null);
    setOpen(HOME_SCOPE, true);

    close(second);

    expect(takeFocus(first)).toBe(true);
    expect(takeFocus(first)).toBe(false);
  });

  it("leaves no stale focus behind when a background tab closes", () => {
    const tabs = createTerminalTabs();
    const { add, close, takeFocus } = tabs.getState();
    const first = add("session", "/repo", null);
    const second = add("session", "/repo", null);
    expect(takeFocus(second)).toBe(true);

    close(second);

    expect(takeFocus(first)).toBe(false);
  });

  it("closes every terminal for a closed session and keeps other shells alive", () => {
    const tabs = createTerminalTabs();
    const { add, follow } = tabs.getState();
    add("session", "/repo", null);
    add("session", "/repo", null);
    const other = add("other", "/repo", null);
    follow({ session: null, other: "/repo" });
    expect(tabs.getState().scopes.session).toBeUndefined();
    expect(tabs.getState().scopes.other?.tabs[0]?.key).toBe(other);
  });

  it("un-ends a tab when its session moves folder", () => {
    const tabs = createTerminalTabs();
    const { add, attach, disconnect, follow } = tabs.getState();
    const only = add("session", "/repo", null);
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
    const only = add("session", "/repo", null);

    exit("pty-unknown");

    expect(tabs.getState().scopes.session?.tabs.map((tab) => tab.key)).toEqual([only]);
  });

  it("moves a tab to a new host when its scope's host changes", () => {
    const tabs = createTerminalTabs();
    const { add, attach, followHosts } = tabs.getState();
    const only = add("session", "/repo", "host-a");
    attach(only, "pty-1");

    followHosts({ session: "host-b" });

    expect(tabs.getState().scopes.session?.tabs[0]).toMatchObject({
      key: only,
      ownerHostId: "host-b",
      hostId: null,
      ended: false,
    });
  });

  it("un-ends a tab when its scope's host changes", () => {
    const tabs = createTerminalTabs();
    const { add, attach, disconnect, followHosts } = tabs.getState();
    const only = add("session", "/repo", "host-a");
    attach(only, "pty-1");
    disconnect("pty-1");
    expect(tabs.getState().scopes.session?.tabs[0]?.ended).toBe(true);

    followHosts({ session: "host-b" });

    expect(tabs.getState().scopes.session?.tabs[0]).toMatchObject({
      key: only,
      ownerHostId: "host-b",
      ended: false,
      hostId: null,
    });
  });

  it("leaves tabs alone for scopes not in the hosts map", () => {
    const tabs = createTerminalTabs();
    const { add, attach, followHosts } = tabs.getState();
    const only = add("session", "/repo", "host-a");
    attach(only, "pty-1");

    followHosts({ other: "host-b" });

    expect(tabs.getState().scopes.session?.tabs[0]).toMatchObject({
      key: only,
      ownerHostId: "host-a",
      hostId: "pty-1",
    });
  });

  it("moves a tab's folder when the hosts map carries a new cwd", () => {
    const tabs = createTerminalTabs();
    const { add, attach, followHosts } = tabs.getState();
    const only = add(HOME_SCOPE, "C:\\work\\app", "host-a");
    attach(only, "pty-1");

    followHosts({ [HOME_SCOPE]: "host-b" }, { [HOME_SCOPE]: "/Users/dev/app" });

    expect(tabs.getState().scopes[HOME_SCOPE]?.tabs[0]).toMatchObject({
      key: only,
      ownerHostId: "host-b",
      cwd: "/Users/dev/app",
      hostId: null,
      ended: false,
    });
  });

  it("never restarts a tab whose host did not change, even when a cwd is offered", () => {
    // A tab opened in a subfolder via "Open terminal here" keeps its folder and its running shell when the
    // effect reruns (e.g. on a threadHosts update) and re-offers the default folder for the same host.
    const tabs = createTerminalTabs();
    const { add, attach, followHosts } = tabs.getState();
    const custom = add(HOME_SCOPE, "C:\\work\\app\\subfolder", "host-a");
    attach(custom, "pty-1");

    // The effect reruns: Home is in the owners map (same host) with the default folder offered.
    followHosts(
      { [HOME_SCOPE]: "host-a", "some-thread": "host-b" },
      { [HOME_SCOPE]: "C:\\work\\app" },
    );

    expect(tabs.getState().scopes[HOME_SCOPE]?.tabs[0]).toMatchObject({
      key: custom,
      ownerHostId: "host-a",
      cwd: "C:\\work\\app\\subfolder",
      hostId: "pty-1",
    });
  });

  it("gives every tab a stable clientTerminalId, regenerated only when its shell is replaced", () => {
    const tabs = createTerminalTabs();
    const { add, restart } = tabs.getState();
    const first = add("session", "/repo", null);
    add("session", "/other", null);
    const [one, two] = tabs.getState().scopes.session!.tabs;
    expect(one!.clientTerminalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(one!.clientTerminalId).not.toBe(two!.clientTerminalId);

    // Nothing about a plain re-read changes it.
    expect(tabs.getState().scopes.session!.tabs[0]!.clientTerminalId).toBe(one!.clientTerminalId);

    restart(first);
    const [replaced, untouched] = tabs.getState().scopes.session!.tabs;
    expect(replaced!.key).not.toBe(first);
    expect(replaced!.cwd).toBe("/repo");
    expect(replaced!.clientTerminalId).not.toBe(one!.clientTerminalId);
    expect(untouched!.clientTerminalId).toBe(two!.clientTerminalId);
  });

  it("marks an explicitly closed tab's surface as closing, and no other", () => {
    const tabs = createTerminalTabs();
    const { add, attach, close, isClosing } = tabs.getState();
    const first = add("session", "/repo", "host-a");
    const second = add("session", "/repo", "host-a");
    attach(first, "pty-1");
    attach(second, "pty-2");
    const firstTab = tabs.getState().scopes.session!.tabs[0]!;
    const secondTab = tabs.getState().scopes.session!.tabs[1]!;

    close(first);

    expect(isClosing(surfaceKeyOf(firstTab, "session"))).toBe(true);
    expect(isClosing(surfaceKeyOf(secondTab, "session"))).toBe(false);
  });

  it("marks the old surface as closing when a tab moves folder or host, with a fresh clientTerminalId", () => {
    const tabs = createTerminalTabs();
    const { add, attach, follow, followHosts, isClosing } = tabs.getState();
    const only = add("session", "/repo", "host-a");
    attach(only, "pty-1");
    const before = tabs.getState().scopes.session!.tabs[0]!;

    // The first hearing only records the folder; the second one moves the shell.
    follow({ session: "/repo" });
    follow({ session: "/other" });

    const moved = tabs.getState().scopes.session!.tabs[0]!;
    expect(isClosing(surfaceKeyOf(before, "session"))).toBe(true);
    expect(isClosing(surfaceKeyOf(moved, "session"))).toBe(false);
    expect(moved.clientTerminalId).not.toBe(before.clientTerminalId);

    followHosts({ session: "host-b" });

    const rehomed = tabs.getState().scopes.session!.tabs[0]!;
    expect(isClosing(surfaceKeyOf(moved, "session"))).toBe(true);
    expect(isClosing(surfaceKeyOf(rehomed, "session"))).toBe(false);
    expect(rehomed.clientTerminalId).not.toBe(moved.clientTerminalId);
  });

  it("marks every surface of a closed session as closing", () => {
    const tabs = createTerminalTabs();
    const { add, follow, isClosing } = tabs.getState();
    add("session", "/repo", null);
    add("session", "/repo", null);
    const held = tabs.getState().scopes.session!.tabs;

    follow({ session: null });

    for (const tab of held) expect(isClosing(surfaceKeyOf(tab, "session"))).toBe(true);
  });
});

describe("stored terminals", () => {
  beforeEach(() => localStorage.clear());

  it("keeps tabs across windows and restores them when their owner resumes terminals", () => {
    const first = createTerminalTabs({ persist: true });
    const key = first.getState().add("session", "/repo", "host-1");
    first.getState().attach(key, "pty-1");

    const second = createTerminalTabs({ persist: true });
    expect(second.getState().pending).toEqual({ session: true });
    expect(second.getState().scopes).toEqual({});

    second.getState().restoreFor("host-1", true, false);

    const restored = second.getState().scopes.session?.tabs;
    expect(restored).toHaveLength(1);
    expect(restored![0]).toMatchObject({
      key,
      hostId: null,
      ended: false,
      recovered: true,
      cwd: "/repo",
      ownerHostId: "host-1",
      clientTerminalId: expect.any(String),
    });
    expect(second.getState().pending).toEqual({});
    // A repeated welcome changes nothing.
    second.getState().restoreFor("host-1", true, false);
    expect(second.getState().scopes.session?.tabs).toHaveLength(1);
    // The key counter is ahead of the restored key, so a new tab never collides with it.
    expect(second.getState().add("session", "/repo", "host-1")).not.toBe(key);
  });

  it("drops stored tabs whose host does not resume terminals", () => {
    const first = createTerminalTabs({ persist: true });
    first.getState().add("session", "/repo", "host-1");

    const second = createTerminalTabs({ persist: true });
    second.getState().restoreFor("host-1", false, false);

    expect(second.getState().scopes).toEqual({});
    expect(second.getState().pending).toEqual({});
    // Storage no longer holds them either: a later window finds nothing.
    expect(createTerminalTabs({ persist: true }).getState().pending).toEqual({});
  });

  it("keeps stored tabs whose owner has not welcomed yet", () => {
    const first = createTerminalTabs({ persist: true });
    first.getState().add("session", "/repo", "host-1");

    const second = createTerminalTabs({ persist: true });
    second.getState().restoreFor("host-2", true, false);
    expect(second.getState().pending).toEqual({ session: true });
    expect(second.getState().scopes).toEqual({});

    second.getState().restoreFor("host-1", true, false);
    expect(second.getState().scopes.session?.tabs).toHaveLength(1);
    expect(second.getState().pending).toEqual({});
  });

  it("lets a tab the user opens themselves take the place of stored ones", () => {
    const first = createTerminalTabs({ persist: true });
    first.getState().add("session", "/repo", "host-1");

    const second = createTerminalTabs({ persist: true });
    second.getState().add("session", "/other", "host-1");
    second.getState().restoreFor("host-1", true, false);

    const tabs = second.getState().scopes.session?.tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs![0]).toMatchObject({ cwd: "/other", recovered: false });
  });

  it("does not store ended tabs", () => {
    const first = createTerminalTabs({ persist: true });
    const key = first.getState().add("session", "/repo", "host-1");
    first.getState().attach(key, "pty-1");
    first.getState().disconnect("pty-1");

    expect(createTerminalTabs({ persist: true }).getState().pending).toEqual({});
  });

  it("takes a restored scope with its thread when the thread is gone", () => {
    const first = createTerminalTabs({ persist: true });
    first.getState().add("session", "/repo", "host-1");

    const second = createTerminalTabs({ persist: true });
    second.getState().restoreFor("host-1", true, false);
    expect(second.getState().scopes.session?.tabs).toHaveLength(1);

    second.getState().follow({});
    expect(second.getState().scopes.session).toBeUndefined();
  });
});

describe("stored terminals, edge cases", () => {
  beforeEach(() => localStorage.clear());

  it("never reuses a stored key for a tab added before the restore", () => {
    const first = createTerminalTabs({ persist: true });
    first.getState().add("A", "/a", "h1");

    const second = createTerminalTabs({ persist: true });
    const own = second.getState().add("B", "/b", "h2");
    second.getState().restoreFor("h1", true, false);

    const keys = [own, ...(second.getState().scopes.A?.tabs.map((tab) => tab.key) ?? [])];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("merges a later owner's stored tabs into a scope that already has tabs", () => {
    const first = createTerminalTabs({ persist: true });
    first.getState().add("S", "/a", "h1");
    first.getState().add("S", "/b", "h2");

    const second = createTerminalTabs({ persist: true });
    second.getState().restoreFor("h1", true, false);
    expect(second.getState().scopes.S?.tabs).toHaveLength(1);

    second.getState().restoreFor("h2", true, false);
    expect(second.getState().scopes.S?.tabs).toHaveLength(2);
  });
});
