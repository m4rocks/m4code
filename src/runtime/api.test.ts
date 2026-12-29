import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { CreateThread } from "@/protocol/CreateThread";
import type { PeerSummary } from "@/protocol/PeerSummary";

import {
  api,
  canProxyMethod,
  connectedHostIds,
  liveSubscription,
  meshSubscribe,
  registerConnection,
  unregisterConnection,
  unsubscribeLiveTarget,
} from "./api";
import { ProtocolMismatchError, type Connection } from "./rpc";
import { useAppStore, type EnvironmentState } from "./store";

function fakeConnection() {
  const request = vi.fn().mockResolvedValue(null);
  return { connection: { request } as unknown as Connection, request };
}

afterEach(() => {
  for (const id of connectedHostIds()) unregisterConnection(id);
  useAppStore.setState({ threadHosts: {}, primaryHostId: null, activeSessionHostId: null, environments: {} });
});

/** A peer summary as a relay reports a live, linked, single-hop target. */
function livePeer(hostId: string, overrides: Record<string, unknown> = {}): PeerSummary {
  return {
    hostId,
    hostName: hostId,
    address: "",
    linked: true,
    reachable: true,
    lastReachedAt: null,
    lastError: null,
    viaHostId: null,
    machine: null,
    clients: [],
    threads: [],
    live: true,
    liveCapabilities: ["peer-proxy-v1", "peer-live-v1"],
    ...overrides,
  } as PeerSummary;
}

/** Sets the store's environments the way boot leaves them: status, welcome capabilities and peer lists. */
function setEnvironments(
  envs: Record<string, { status: string; isLocal?: boolean; capabilities?: string[]; peers?: PeerSummary[] }>,
): void {
  const environments = Object.fromEntries(
    Object.entries(envs).map(([id, env]) => [
      id,
      {
        id,
        name: id,
        url: "",
        address: null,
        isLocal: env.isLocal ?? false,
        status: env.status,
        welcome: { host: { capabilities: env.capabilities ?? [] } },
        projects: [],
        threads: {},
        harnesses: [],
        usage: [],
        settings: null,
        peers: env.peers ?? [],
      } as unknown as EnvironmentState,
    ]),
  );
  useAppStore.setState({ environments });
}

const RELAY_CAPABILITIES = ["peer-proxy-v1", "peer-live-v1"];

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

describe("live mesh relay routing", () => {
  it("routes directly while the target has an open connection, even when a relay could reach it", async () => {
    const relay = fakeConnection();
    const direct = fakeConnection();
    registerConnection("relay", relay.connection, { url: "", token: null, primary: true });
    registerConnection("target", direct.connection, { url: "", token: null });
    setEnvironments({
      relay: { status: "open", capabilities: RELAY_CAPABILITIES, peers: [livePeer("target")] },
      target: { status: "open" },
    });
    useAppStore.setState({ threadHosts: { t1: "target" }, primaryHostId: "relay" });

    await api.interruptThread("t1");

    expect(direct.request).toHaveBeenCalledWith("threads.interrupt", { id: "t1" });
    expect(relay.request).not.toHaveBeenCalled();
  });

  it("routes through mesh.call when the target is not directly open and a relay lists it live", async () => {
    const relay = fakeConnection();
    registerConnection("relay", relay.connection, { url: "", token: null, primary: true });
    setEnvironments({
      relay: { status: "open", capabilities: RELAY_CAPABILITIES, peers: [livePeer("target")] },
      target: { status: "offline" },
    });
    useAppStore.setState({ threadHosts: { t1: "target" }, primaryHostId: "relay" });
    relay.request.mockResolvedValue({ ok: true });

    await expect(api.interruptThread("t1")).resolves.toEqual({ ok: true });

    // The inner params travel verbatim inside mesh.call's params; nothing is wrapped at the top level.
    expect(relay.request).toHaveBeenCalledWith("mesh.call", {
      targetHostId: "target",
      method: "threads.interrupt",
      params: { id: "t1" },
    });
  });

  it("never proxies the methods the host refuses to relay", async () => {
    const relay = fakeConnection();
    registerConnection("relay", relay.connection, { url: "", token: null, primary: true });
    setEnvironments({
      relay: { status: "open", capabilities: RELAY_CAPABILITIES, peers: [livePeer("target")] },
    });
    useAppStore.setState({ primaryHostId: "relay" });

    await expect(api.devices("target")).rejects.toThrow("not connected");
    await expect(api.setSettings("theme", "dark", "target")).rejects.toThrow("not connected");
    await expect(api.peers("target")).rejects.toThrow("not connected");
    expect(relay.request).not.toHaveBeenCalled();

    expect(canProxyMethod("devices.list")).toBe(false);
    expect(canProxyMethod("settings.set")).toBe(false);
    expect(canProxyMethod("peers.list")).toBe(false);
    expect(canProxyMethod("replicas.list")).toBe(false);
    expect(canProxyMethod("mesh.call")).toBe(false);
    expect(canProxyMethod("host.hello")).toBe(false);
    expect(canProxyMethod("threads.get")).toBe(true);
    expect(canProxyMethod("message.send")).toBe(true);
    expect(canProxyMethod("terminal.input")).toBe(true);
  });

  it("keeps a proxied terminal on its relay after a direct socket to its host opens", async () => {
    const relay = fakeConnection();
    registerConnection("relay", relay.connection, { url: "", token: null, primary: true });
    registerConnection("target", fakeConnection().connection, { url: "", token: null });
    setEnvironments({
      relay: { status: "open", capabilities: RELAY_CAPABILITIES, peers: [livePeer("target")] },
    });
    useAppStore.setState({ primaryHostId: "relay" });
    relay.request.mockImplementation((method: string) =>
      method === "mesh.subscribe"
        ? Promise.resolve({ subscriptionId: "sub-1", bootId: "b", seq: 1, liveId: "live-1" })
        : method === "mesh.call"
          ? Promise.resolve({ id: "tty-1" })
          : Promise.resolve(null),
    );

    const opened = await api.openTerminal("/work", 80, 24, "target");

    expect(opened.id).toBe("tty-1");
    // The open bound to the subscription's liveId, so the terminal's output flows back over mesh.event.
    expect(relay.request).toHaveBeenCalledWith("mesh.call", {
      targetHostId: "target",
      method: "terminal.open",
      params: { cwd: "/work", cols: 80, rows: 24 },
      liveId: "live-1",
    });

    // A direct socket to the target opens and welcomes: new calls would go direct, but the shell stays put.
    const direct = fakeConnection();
    registerConnection("target", direct.connection, { url: "", token: null });
    setEnvironments({
      relay: { status: "open", capabilities: RELAY_CAPABILITIES, peers: [livePeer("target")] },
      target: { status: "open" },
    });
    relay.request.mockClear();

    await api.terminalInput("tty-1", "ls\r");

    // Input is one request per keystroke: marked durable so a drop rejects it instead of replaying it stale.
    expect(relay.request).toHaveBeenCalledWith(
      "mesh.call",
      {
        targetHostId: "target",
        method: "terminal.input",
        params: { id: "tty-1", data: "ls\r" },
        liveId: "live-1",
      },
      { durable: true },
    );
    expect(direct.request).not.toHaveBeenCalled();
  });

  it("drops relay subscriptions on direct takeover, but keeps one streaming a proxied terminal", async () => {
    const relay = fakeConnection();
    registerConnection("relay", relay.connection, { url: "", token: null, primary: true });
    registerConnection("target", fakeConnection().connection, { url: "", token: null });
    relay.request.mockImplementation((method: string) =>
      method === "mesh.subscribe"
        ? Promise.resolve({ subscriptionId: "sub-1", bootId: "b", seq: 1, liveId: "live-1" })
        : method === "mesh.call"
          ? Promise.resolve({ id: "tty-1" })
          : Promise.resolve(null),
    );

    await meshSubscribe("relay", "target", { threadIds: ["t1"] });
    expect(liveSubscription("relay", "target")).toMatchObject({ liveId: "live-1" });

    unsubscribeLiveTarget("target");
    expect(liveSubscription("relay", "target")).toBeNull();
    expect(relay.request).toHaveBeenCalledWith("mesh.unsubscribe", { subscriptionId: "sub-1" });

    // With a proxied terminal latched, the subscription stays: its output still flows over it.
    setEnvironments({
      relay: { status: "open", capabilities: RELAY_CAPABILITIES, peers: [livePeer("target")] },
    });
    useAppStore.setState({ primaryHostId: "relay" });
    await api.openTerminal("/work", 80, 24, "target");
    await meshSubscribe("relay", "target", { threadIds: [] });
    relay.request.mockClear();

    unsubscribeLiveTarget("target");
    expect(liveSubscription("relay", "target")).not.toBeNull();
    expect(relay.request).not.toHaveBeenCalledWith("mesh.unsubscribe", expect.anything());
  });
});
