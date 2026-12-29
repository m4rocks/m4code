import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { CreateThread } from "@/protocol/CreateThread";

import { api, connectedHostIds, registerConnection, unregisterConnection } from "./api";
import { ProtocolMismatchError, type Connection } from "./rpc";
import { useAppStore } from "./store";

function fakeConnection() {
  const request = vi.fn().mockResolvedValue(null);
  return { connection: { request } as unknown as Connection, request };
}

afterEach(() => {
  for (const id of connectedHostIds()) unregisterConnection(id);
  useAppStore.setState({ threadHosts: {}, primaryHostId: null, activeSessionHostId: null });
});

describe("session-level host routing", () => {
  it("sends a thread's interrupt to the host that owns the session, not the default connection", async () => {
    const local = fakeConnection();
    const remote = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    registerConnection("remote", remote.connection, { url: "", token: null });
    useAppStore.setState({ threadHosts: { t1: "remote" }, primaryHostId: "local" });

    await api.interruptThread("t1");

    expect(remote.request).toHaveBeenCalledWith("threads.interrupt", { id: "t1" });
    expect(local.request).not.toHaveBeenCalled();
  });

  it("falls back to the active session's host for a thread with no recorded owner", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    useAppStore.setState({ primaryHostId: "local" });

    await api.interruptThread("t1");

    expect(local.request).toHaveBeenCalledWith("threads.interrupt", { id: "t1" });
  });
});

describe("protocol negotiation", () => {
  it("sends the current version and rejects a host on another version", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    local.request.mockResolvedValue({ host: { protocolVersion: 1 } });
    const identity = { clientKind: "browser", clientId: "client", deviceName: "Browser" } as const;

    const attempt = api.hello(identity);
    await expect(attempt).rejects.toBeInstanceOf(ProtocolMismatchError);
    await expect(attempt).rejects.toThrow("Update m4code");
    expect(local.request).toHaveBeenCalledWith("host.hello", { ...identity, appends: true, lazyImages: true, protocolVersion: 2 });

    const welcome = { host: { protocolVersion: 2 } };
    local.request.mockResolvedValue(welcome);
    await expect(api.hello(identity)).resolves.toBe(welcome);
  });
});

describe("terminal routing", () => {
  it("opens with a clientTerminalId and latches the terminal to its host", async () => {
    const local = fakeConnection();
    const remote = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    registerConnection("remote", remote.connection, { url: "", token: null });
    useAppStore.setState({ primaryHostId: "local" });
    local.request.mockResolvedValue({ id: "tty-1", seq: 4, cols: 80, rows: 24 });

    const opened = await api.openTerminal("/work", 80, 24, "local", "client-1");

    expect(opened).toEqual({ id: "tty-1", seq: 4, cols: 80, rows: 24 });
    expect(local.request).toHaveBeenCalledWith("terminal.open", {
      cwd: "/work",
      cols: 80,
      rows: 24,
      clientTerminalId: "client-1",
    });

    // Input follows the latched host even when another host has become the active one.
    useAppStore.setState({ activeSessionHostId: "remote" });
    await api.terminalInput("tty-1", "ls\r");
    expect(local.request).toHaveBeenCalledWith("terminal.input", { id: "tty-1", data: "ls\r" });
    expect(remote.request).not.toHaveBeenCalled();
  });

  it("omits clientTerminalId when none is given", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    useAppStore.setState({ primaryHostId: "local" });
    local.request.mockResolvedValue({ id: "tty-1" });

    await api.openTerminal("/work", 80, 24, "local");

    expect(local.request).toHaveBeenCalledWith("terminal.open", { cwd: "/work", cols: 80, rows: 24 });
  });

  it("attaches on the terminal's own host with afterSeq, and re-latches the routing", async () => {
    const local = fakeConnection();
    const remote = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    registerConnection("remote", remote.connection, { url: "", token: null });
    useAppStore.setState({ primaryHostId: "local" });
    local.request.mockResolvedValue({ id: "tty-1" });
    await api.openTerminal("/work", 80, 24, "local");
    local.request.mockClear();
    useAppStore.setState({ activeSessionHostId: "remote" });
    local.request.mockResolvedValue({
      id: "tty-1",
      seq: 9,
      cols: 80,
      rows: 24,
      exited: false,
      truncated: true,
      fromSeq: 5,
    });

    const result = await api.attachTerminal("tty-1", 4);

    expect(result).toMatchObject({ id: "tty-1", seq: 9, truncated: true, fromSeq: 5 });
    expect(local.request).toHaveBeenCalledWith("terminal.attach", { id: "tty-1", afterSeq: 4 });
    expect(remote.request).not.toHaveBeenCalled();

    // Still latched to the opening host afterwards.
    await api.terminalInput("tty-1", "x");
    expect(local.request).toHaveBeenCalledWith("terminal.input", { id: "tty-1", data: "x" });
  });

  it("keeps the routing across a detach and forgets it only on close", async () => {
    const local = fakeConnection();
    const remote = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    registerConnection("remote", remote.connection, { url: "", token: null });
    useAppStore.setState({ primaryHostId: "local" });
    local.request.mockResolvedValue({ id: "tty-1" });
    await api.openTerminal("/work", 80, 24, "local");

    await api.detachTerminal("tty-1");
    expect(local.request).toHaveBeenCalledWith("terminal.detach", { id: "tty-1" });

    // A detach is not a close: the terminal still routes to the host that owns it.
    useAppStore.setState({ activeSessionHostId: "remote" });
    await api.terminalInput("tty-1", "x");
    expect(local.request).toHaveBeenCalledWith("terminal.input", { id: "tty-1", data: "x" });
    expect(remote.request).not.toHaveBeenCalled();

    await api.closeTerminal("tty-1");
    expect(local.request).toHaveBeenCalledWith("terminal.close", { id: "tty-1" });

    // Forgotten: the next call falls back to the active session's host.
    await api.terminalInput("tty-1", "y");
    expect(remote.request).toHaveBeenCalledWith("terminal.input", { id: "tty-1", data: "y" });
  });

  it("lists the terminals of the asked host", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    useAppStore.setState({ primaryHostId: "local" });
    local.request.mockResolvedValue([{ id: "tty-1", cwd: "/work" }]);

    await expect(api.listTerminals("local")).resolves.toEqual([{ id: "tty-1", cwd: "/work" }]);
    expect(local.request).toHaveBeenCalledWith("terminal.list", {});
  });
});

describe("durable send options", () => {
  const thread: CreateThread = {
    cwd: null,
    harness: null,
    model: null,
    effort: null,
    permission: null,
    prompt: "hi",
    attachments: [],
    parentId: null,
    side: false,
    worktree: false,
  };

  it("forwards commandId and durable on sendMessage, to the explicit host", async () => {
    const local = fakeConnection();
    const remote = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    registerConnection("remote", remote.connection, { url: "", token: null });
    useAppStore.setState({ threadHosts: { t1: "local" }, primaryHostId: "local" });

    await api.sendMessage(
      { threadId: "t1", text: "hi", attachments: [], steer: false },
      { commandId: "cmd-1", durable: true, hostId: "remote" },
    );

    expect(remote.request).toHaveBeenCalledWith(
      "message.send",
      { threadId: "t1", text: "hi", attachments: [], steer: false, commandId: "cmd-1" },
      { durable: true },
    );
    expect(local.request).not.toHaveBeenCalled();
  });

  it("keeps sendMessage backward compatible without options", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });
    useAppStore.setState({ threadHosts: { t1: "local" }, primaryHostId: "local" });

    await api.sendMessage({ threadId: "t1", text: "hi", attachments: [], steer: false });

    expect(local.request).toHaveBeenCalledWith("message.send", {
      threadId: "t1",
      text: "hi",
      attachments: [],
      steer: false,
    });
  });

  it("forwards commandId and durable on createThread", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });

    await api.createThread(thread, "local", { commandId: "cmd-2", durable: true });

    expect(local.request).toHaveBeenCalledWith("threads.create", { ...thread, commandId: "cmd-2" }, { durable: true });
  });

  it("keeps createThread backward compatible without options", async () => {
    const local = fakeConnection();
    registerConnection("local", local.connection, { url: "", token: null, primary: true });

    await api.createThread(thread, "local");

    expect(local.request).toHaveBeenCalledWith("threads.create", { ...thread });
  });
});
