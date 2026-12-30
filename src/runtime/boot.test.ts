import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { NEW_SESSION_DRAFT, useComposerDraft } from "@/composer/composerDraft";
import { localDrafts, readDraft, writeDraft } from "@/composer/composer.logic";
import type { Platform, PlatformKind } from "@/platform";
import type { Entry } from "@/protocol/Entry";
import type { Replica } from "@/protocol/Replica";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadState } from "@/protocol/ThreadState";
import type { Welcome } from "@/protocol/Welcome";

import {
  createAwayClock,
  outboxReplayHandlers,
  reconnectHost,
  RESUME_RELOAD_AFTER_MS,
  startRuntime,
  subscribeHostEvents,
} from "./boot";
import { useHosts } from "./hosts";
import { usePendingSends } from "./pendingSends";
import { Connection, ProtocolMismatchError, RpcError, type SocketLike } from "./rpc";
import type { OutboxRow } from "./sendOutbox";
import { forgetHost, rememberedHosts, rememberHost, replicaKey, replicas } from "./sessionCache";
import { useSelection } from "./selection";
import { refreshReplicas, useAppStore } from "./store";

const mocks = vi.hoisted(() => ({
  hello: vi.fn(),
  getThread: vi.fn(),
  unsubscribeThread: vi.fn(),
  triageThread: vi.fn(),
  setVisibility: vi.fn(),
  invitePeer: vi.fn(),
  getPlatform: vi.fn(),
  notify: vi.fn(),
  nudgeRelay: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  listOutbox: vi.fn(),
  replayHost: vi.fn(),
  clearHostOutbox: vi.fn(),
  meshSubscribe: vi.fn(),
  meshUnsubscribe: vi.fn(),
  hasProxiedTerminals: vi.fn(),
  liveSubscription: vi.fn(),
  unsubscribeLiveTarget: vi.fn(),
  forgetLiveRelay: vi.fn(),
}));

vi.mock("@/runtime/api", () => ({
  api: {
    hello: (identity: unknown, _hostId?: unknown, conditional?: unknown) =>
      conditional === undefined ? mocks.hello(identity) : mocks.hello(identity, conditional),
    getThread: (id: string) => mocks.getThread(id),
    unsubscribeThread: (id: string) => mocks.unsubscribeThread(id),
    triageThread: (id: string, action: string) => mocks.triageThread(id, action),
    setVisibility: (visible: boolean, hostId?: string | null) => mocks.setVisibility(visible, hostId),
    invitePeer: (peerId: string, via: string) => mocks.invitePeer(peerId, via),
  },
  registerConnection: () => undefined,
  rekeyConnection: () => undefined,
  unregisterConnection: () => undefined,
  meshSubscribe: (...args: unknown[]) => mocks.meshSubscribe(...args),
  meshUnsubscribe: (...args: unknown[]) => mocks.meshUnsubscribe(...args),
  hasProxiedTerminals: (...args: unknown[]) => mocks.hasProxiedTerminals(...args),
  liveSubscription: (...args: unknown[]) => mocks.liveSubscription(...args),
  unsubscribeLiveTarget: (...args: unknown[]) => mocks.unsubscribeLiveTarget(...args),
  forgetLiveRelay: (...args: unknown[]) => mocks.forgetLiveRelay(...args),
}));

vi.mock("@/platform", () => ({ getPlatform: () => mocks.getPlatform() }));
vi.mock("./lazyToast", () => ({
  lazyToast: {
    info: (title: string, options?: unknown) => mocks.info(title, options),
    error: (title: string, options?: unknown) => mocks.error(title, options),
    message: () => undefined,
  },
}));
vi.mock("./sendOutbox", () => ({
  listOutbox: () => mocks.listOutbox(),
  replayHost: (hostId: string, handlers: unknown) => mocks.replayHost(hostId, handlers),
  clearHostOutbox: (hostId: string) => mocks.clearHostOutbox(hostId),
}));
vi.mock("./relay", () => ({
  startRelay: () => () => {},
  clearRemoteCheckpoints: () => {},
  nudgeRelay: (fast?: boolean) => mocks.nudgeRelay(fast),
  receiveClose: () => {},
}));

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send(): void {
    // Nothing listens to what the client sends here; the frames under test come from the host side.
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function fakePlatform(kind: PlatformKind): Platform {
  return {
    kind,
    platformName: kind === "desktop" ? "macos" : "web",
    connection: () => Promise.resolve({ url: "ws://127.0.0.1:8734/ws", token: null }),
    openExternal: () => Promise.resolve(),
    notify: (title: string, body: string) => {
      mocks.notify(title, body);
      return Promise.resolve();
    },
    pickFolder: null,
    revealFolder: null,
    window: null,
  };
}

function welcome(): Welcome {
  return {
    host: {
      environmentId: "env-1",
      hostName: "studio",
      address: null,
      protocolVersion: 2,
      version: "1.0.0",
      capabilities: [],
      pairingOpen: false,
      machine: null,
    },
    home: "/home/me",
    projects: [],
    threads: [],
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    seq: 1,
  };
}

function threadState(): ThreadState {
  return {
    plan: [],
    commands: [],
    config: [],
    modes: [],
    mode: null,
    cacheUsage: {
      turns: 0,
      input_tokens: 0,
      cached_read_tokens: 0,
      cached_write_tokens: 0,
      output_tokens: 0,
      last_input_tokens: 0,
      last_cached_read_tokens: 0,
      last_cached_write_tokens: 0,
    },
    pending: [],
    queued: [],
    turnStartedAt: null,
    checkpoints: [],
    turns: [],
    configErrors: [],
    attachedGithub: [],
    linkedSessions: [],
  };
}

function detail(id: string, entries: Entry[]): ThreadDetail {
  return {
    summary: {
      id,
      projectId: null,
      cwd: "/work/app",
      title: `Thread ${id}`,
      harness: "claude",
      model: null,
      effort: null,
      permission: null,
      status: "idle",
      statusReason: null,
      createdAt: 1,
      lastActivity: 2,
      lastVisitedAt: null,
      snoozedUntil: null,
      pinnedAt: null,
      closedAt: null,
      position: null,
      parentId: null,
      side: false,
      worktree: null,
      tokens: 0,
      costUsd: null,
      context: null,
      native: false,
    },
    entries,
    state: threadState(),
  };
}

/** The runtime started with one host, with a socket a test can drive from the host's side. */
async function attach(kind: PlatformKind) {
  const sockets: FakeSocket[] = [];
  vi.stubGlobal("WebSocket", function () {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  });
  // A socket that goes away asks over HTTP whether the pairing was revoked; nobody answers here.
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  mocks.getPlatform.mockResolvedValue(fakePlatform(kind));
  useHosts.setState({ hosts: kind === "desktop" ? [] : [{ id: "env-1", name: "studio", url: "ws://studio:8734/ws", token: "t" }] });
  const runtime = await startRuntime();
  return {
    socket: sockets[0],
    stop: () => {
      runtime.stop();
      useHosts.setState({ hosts: [] });
      vi.unstubAllGlobals();
    },
  };
}

function settle(): Promise<void> {
  // Longer than a batch of events waits for its frame (`eventBatch.ts`).
  return new Promise((done) => setTimeout(done, 80));
}

beforeEach(() => {
  mocks.hello.mockReset().mockResolvedValue(welcome());
  mocks.getThread.mockReset().mockImplementation((id: string) => Promise.resolve(detail(id, [{ User: "hi" }])));
  mocks.unsubscribeThread.mockReset().mockResolvedValue(null);
  mocks.triageThread.mockReset().mockResolvedValue(null);
  mocks.setVisibility.mockReset().mockResolvedValue(null);
  mocks.invitePeer.mockReset();
  mocks.notify.mockReset();
  mocks.nudgeRelay.mockReset();
  mocks.info.mockReset();
  mocks.error.mockReset();
  mocks.listOutbox.mockReset().mockResolvedValue([]);
  mocks.replayHost.mockReset().mockResolvedValue(undefined);
  mocks.clearHostOutbox.mockReset().mockResolvedValue(undefined);
  mocks.meshSubscribe.mockReset().mockResolvedValue({ subscriptionId: "sub-1", bootId: "b", seq: 1, liveId: "live-1" });
  mocks.meshUnsubscribe.mockReset();
  mocks.hasProxiedTerminals.mockReset().mockReturnValue(false);
  mocks.liveSubscription.mockReset().mockReturnValue(null);
  mocks.unsubscribeLiveTarget.mockReset();
  mocks.forgetLiveRelay.mockReset();
  useSelection.setState({ threadId: null });
  usePendingSends.setState({ byThread: {}, starting: null });
  useComposerDraft.setState({ pending: {}, handoff: {} });
  window.localStorage.clear();
  useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
  useAppStore.setState({
    status: "connecting",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    details: {},
    openThreads: [],
    environments: {},
    primaryHostId: null,
    threadHosts: {},
  });
});

describe("runtime wiring", () => {
  it("reloads the workspace when the host says this client lagged", async () => {
    mocks.hello.mockResolvedValue({ ...welcome(), threads: [detail("t1", []).summary] });
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    expect(mocks.hello).toHaveBeenCalledTimes(1);

    useAppStore.getState().openThread("t1");
    socket.receive({ jsonrpc: "2.0", method: "resync", params: {} });
    await settle();

    expect(mocks.hello).toHaveBeenCalledTimes(2);
    expect(mocks.getThread).toHaveBeenCalledWith("t1");
    expect(useAppStore.getState().details.t1).toBeDefined();
    stop();
  });

  it("pipelines threads.get alongside host.hello on resync instead of waiting a round trip", async () => {
    let resolveHello!: (value: Welcome) => void;
    mocks.hello.mockResolvedValueOnce({ ...welcome(), threads: [detail("t1", []).summary] });
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();

    useAppStore.getState().openThread("t1");
    mocks.hello.mockImplementationOnce(() => new Promise<Welcome>((resolve) => (resolveHello = resolve)));
    socket.receive({ jsonrpc: "2.0", method: "resync", params: {} });

    // `threads.get` is already dispatched before `host.hello` resolves.
    await vi.waitFor(() => expect(mocks.getThread).toHaveBeenCalledWith("t1"));
    resolveHello({ ...welcome(), threads: [detail("t1", []).summary] });
    await settle();
    expect(useAppStore.getState().details.t1).toBeDefined();
    stop();
  });

  it("nudges replica sync fast when the host pushes replicasChanged", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();

    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "replicasChanged" } });
    await settle();
    expect(mocks.nudgeRelay).toHaveBeenCalledWith(true);
    stop();
  });

  it("nudges replica sync on thread events, fast only when replicas changed too", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    mocks.nudgeRelay.mockClear();

    // A thread event on its own nudges a normal (non-fast) sync, so the guard stays fresh.
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "thread", seq: 1, thread: detail("t1", []).summary },
    });
    await settle();
    expect(mocks.nudgeRelay).toHaveBeenCalledTimes(1);
    expect(mocks.nudgeRelay).toHaveBeenLastCalledWith(false);

    // threadRemoved nudges the same way.
    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "threadRemoved", seq: 2, id: "t1" } });
    await settle();
    expect(mocks.nudgeRelay).toHaveBeenCalledTimes(2);
    expect(mocks.nudgeRelay).toHaveBeenLastCalledWith(false);

    // A batch holding both a thread event and replicasChanged nudges once, fast.
    mocks.nudgeRelay.mockClear();
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "thread", seq: 3, thread: detail("t1", []).summary },
    });
    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "replicasChanged" } });
    await settle();
    expect(mocks.nudgeRelay).toHaveBeenCalledTimes(1);
    expect(mocks.nudgeRelay).toHaveBeenCalledWith(true);
    stop();
  });

  it("reloads once on wake after being away: on pong if alive, or on reconnect if dead", async () => {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("WebSocket", function () {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    mocks.getPlatform.mockResolvedValue(fakePlatform("browser"));
    useHosts.setState({ hosts: [{ id: "env-1", name: "studio", url: "ws://studio:8734/ws", token: "t" }] });
    let now = 1_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const sent: string[] = [];
    const origSend = FakeSocket.prototype.send;
    FakeSocket.prototype.send = function (this: FakeSocket, data?: string) {
      if (typeof data === "string") sent.push(data);
      return origSend.call(this);
    };
    const runtime = await startRuntime();
    try {
      sockets[0]!.open();
      await settle();
      expect(mocks.hello).toHaveBeenCalledTimes(1);

      // Go away for longer than RESUME_RELOAD_AFTER_MS, come back on a live socket that answers the resume ping.
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      now += RESUME_RELOAD_AFTER_MS + 1_000;
      sent.length = 0;
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      // Before pong, hello has NOT been fired yet.
      expect(mocks.hello).toHaveBeenCalledTimes(1);
      const ping = JSON.parse(sent.find((raw) => raw.includes('"method":"ping"')) ?? "{}") as { id?: unknown };
      sockets[0]!.receive({ jsonrpc: "2.0", id: ping.id, result: "pong" });
      await settle();
      expect(mocks.hello).toHaveBeenCalledTimes(2);
    } finally {
      FakeSocket.prototype.send = origSend;
      visibility.mockRestore();
      dateNow.mockRestore();
      runtime.stop();
      useHosts.setState({ hosts: [] });
      vi.unstubAllGlobals();
    }
  });

  it("sends ifBootId/ifSeq on reconnect and omits them on forced resync", async () => {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("WebSocket", function () {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    mocks.getPlatform.mockResolvedValue(fakePlatform("browser"));
    useHosts.setState({ hosts: [{ id: "env-1", name: "studio", url: "ws://studio:8734/ws", token: "t" }] });
    mocks.hello.mockResolvedValueOnce({ ...welcome(), bootId: "b-1", seq: 7, threads: [detail("t1", []).summary] });
    const runtime = await startRuntime();
    try {
      sockets[0]!.open();
      await settle();
      expect(mocks.hello).toHaveBeenLastCalledWith(expect.objectContaining({ clientKind: "browser" }));

      // Reconnect opens a new socket, sends conditional ifBootId + ifSeq, and keeps existing threads when unchanged.
      mocks.hello.mockResolvedValueOnce({ ...welcome(), bootId: "b-1", seq: 7, threads: [], projects: [], threadsUnchanged: true });
      runtime.reconnectAll();
      sockets[1]!.open();
      await settle();
      expect(mocks.hello).toHaveBeenLastCalledWith(expect.anything(), { ifBootId: "b-1", ifSeq: 7 });
      expect(useAppStore.getState().threads.t1).toBeDefined();

      // Forced resync omits conditional parameters so a full snapshot is always fetched.
      mocks.hello.mockResolvedValueOnce({ ...welcome(), bootId: "b-1", seq: 9, threads: [detail("t1", []).summary] });
      sockets[1]!.receive({ jsonrpc: "2.0", method: "resync", params: {} });
      await settle();
      expect(mocks.hello).toHaveBeenLastCalledWith(expect.objectContaining({ clientKind: "browser" }));
      expect(mocks.hello.mock.lastCall).toHaveLength(1);
    } finally {
      runtime.stop();
      useHosts.setState({ hosts: [] });
      vi.unstubAllGlobals();
    }
  });

  it("never auto-connects a peer named by a controlled host", async () => {
    mocks.hello.mockResolvedValue({
      ...welcome(),
      access: "controlled",
      peers: [
        {
          hostId: "peer-9",
          hostName: "Peer",
          address: "https://peer.tail.ts.net:8734",
          linked: false,
          reachable: true,
          lastReachedAt: null,
          lastError: null,
          viaHostId: null,
          machine: null,
          clients: [],
          threads: [],
        },
      ],
    });
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    expect(mocks.invitePeer).not.toHaveBeenCalled();

    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: {
        type: "peers",
        access: "controlled",
        peers: [
          {
            hostId: "peer-10",
            hostName: "Peer Two",
            address: "https://peer2.tail.ts.net:8734",
            linked: false,
            reachable: true,
            lastReachedAt: null,
            lastError: null,
            viaHostId: null,
            machine: null,
            clients: [],
            threads: [],
          },
        ],
      },
    });
    await settle();
    expect(mocks.invitePeer).not.toHaveBeenCalled();
    stop();
  });

  it("announces a member joining once per member and join time", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    const member = {
      kind: "host",
      id: "member-1",
      name: "Laptop",
      access: "full",
      removed: false,
      joinedAt: 123,
      addedBy: "Studio",
      revokedAt: null,
      updatedAt: 1,
      origin: "studio",
    };
    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "memberJoined", member } });
    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "memberJoined", member } });
    await settle();
    expect(mocks.info).toHaveBeenCalledTimes(1);
    expect(mocks.info).toHaveBeenCalledWith(
      "Laptop joined your network",
      expect.objectContaining({
        description: "Added from Studio.",
        action: expect.objectContaining({ label: "Review" }),
      }),
    );
    stop();
  });

  it("names a phone the way a manual pairing does, so it is recognisable on hosts it pairs with by itself", async () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      );
    const { socket, stop } = await attach("mobile");
    socket.open();
    await settle();

    expect(mocks.hello).toHaveBeenCalledWith({ clientKind: "mobile", clientId: expect.any(String), deviceName: "Safari on iPhone" });
    stop();
    agent.mockRestore();
  });

  it("shows a notification itself in a browser only while the app is hidden", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    const visibility = vi.spyOn(document, "visibilityState", "get");

    visibility.mockReturnValue("visible");
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "notify", threadId: "t1", title: "Done", body: "The turn finished", kind: "done" },
    });
    await settle();
    expect(mocks.notify).not.toHaveBeenCalled();

    visibility.mockReturnValue("hidden");
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "notify", threadId: "t1", title: "Done", body: "The turn finished", kind: "done" },
    });
    await settle();
    expect(mocks.notify).toHaveBeenCalledWith("Done", "The turn finished");

    visibility.mockRestore();
    stop();
  });

  it("leaves notifications to the desktop shell, which shows them natively", async () => {
    const { socket, stop } = await attach("desktop");
    socket.open();
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "notify", threadId: "t1", title: "Done", body: "The turn finished", kind: "done" },
    });
    await settle();

    expect(mocks.notify).not.toHaveBeenCalled();
    stop();
  });

  it("leaves the window's own host's visibility to the desktop shell and reports remote hosts", async () => {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("WebSocket", function () {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    mocks.getPlatform.mockResolvedValue(fakePlatform("desktop"));
    useHosts.setState({ hosts: [{ id: "env-remote", name: "studio", url: "ws://studio:8734/ws", token: "t" }] });
    // The local host answers first (it mounts first), the remote host second, each with its own id.
    mocks.hello
      .mockResolvedValueOnce({ ...welcome(), host: { ...welcome().host, environmentId: "env-local" } })
      .mockResolvedValueOnce({ ...welcome(), host: { ...welcome().host, environmentId: "env-remote" } });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const runtime = await startRuntime();
    try {
      sockets[0]!.open();
      await settle();
      sockets[1]!.open();
      await settle();
      // The renderer never reports the local host — the shell does, from the OS focus and idle state, which the
      // page cannot see — but it reports the remote host on connect and on every attention change.
      expect(mocks.setVisibility).toHaveBeenCalledTimes(1);
      expect(mocks.setVisibility).toHaveBeenLastCalledWith(expect.any(Boolean), "env-remote");
      window.dispatchEvent(new Event("focus"));
      await settle();
      expect(mocks.setVisibility).toHaveBeenCalledTimes(2);
      expect(mocks.setVisibility).toHaveBeenLastCalledWith(expect.any(Boolean), "env-remote");
    } finally {
      visibility.mockRestore();
      runtime.stop();
      useHosts.setState({ hosts: [] });
      vi.unstubAllGlobals();
    }
  });

  it("reports visibility for a browser client's hosts", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    expect(mocks.setVisibility).toHaveBeenCalledWith(expect.any(Boolean), "env-1");
    stop();
  });

  it("drops the selection when the host removes the thread it points at", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    const thread = { id: "t1", title: "One", status: "idle", closedAt: null, snoozedUntil: null, parentId: null, side: false, createdAt: 1, lastActivity: 1 };
    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "thread", seq: 1, thread } });
    await settle();
    useSelection.setState({ threadId: "t1" });

    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "threadRemoved", seq: 2, id: "t1" } });
    await settle();

    expect(useSelection.getState().threadId).toBeNull();
    stop();
  });

  it("routes a relay's mesh.event to the target host's conversation and to event listeners", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    const heard: Array<[string, unknown, string]> = [];
    const unsubscribe = subscribeHostEvents((method, params, hostId) => heard.push([method, params, hostId]));
    useAppStore.getState().openThread("t9");
    useAppStore.setState({ threadHosts: { t9: "env-9" } });
    const entry = { type: "entry", threadId: "t9", index: 0, entry: { User: "hi" } };

    socket.receive({
      jsonrpc: "2.0",
      method: "mesh.event",
      params: { hostId: "env-9", subscriptionId: "sub-1", event: entry },
    });
    await settle();

    expect(useAppStore.getState().details.t9?.entries).toEqual([{ User: "hi" }]);
    expect(heard).toContainEqual(["event", entry, "env-9"]);
    // No environment is fabricated for a host this client is not connected to.
    expect(useAppStore.getState().environments["env-9"]).toBeUndefined();
    unsubscribe();
    stop();
  });

  it("leaves a relay's workspace summaries out of the store rather than fabricating an environment", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();

    socket.receive({
      jsonrpc: "2.0",
      method: "mesh.event",
      params: {
        hostId: "env-9",
        subscriptionId: "sub-1",
        event: { type: "thread", seq: 1, thread: detail("t9", []).summary },
      },
    });
    await settle();

    expect(useAppStore.getState().environments["env-9"]).toBeUndefined();
    stop();
  });

  it("refreshes the open threads of the host a relay resynced, and no other host's", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    useAppStore.getState().openThread("t9");
    useAppStore.setState({ threadHosts: { t9: "env-9" } });
    mocks.getThread.mockClear();

    socket.receive({ jsonrpc: "2.0", method: "mesh.resync", params: { hostId: "env-9", subscriptionId: "sub-1" } });
    await settle();
    expect(mocks.getThread).toHaveBeenCalledWith("t9");

    mocks.getThread.mockClear();
    socket.receive({ jsonrpc: "2.0", method: "mesh.resync", params: { hostId: "env-other", subscriptionId: "sub-1" } });
    await settle();
    expect(mocks.getThread).not.toHaveBeenCalled();
    stop();
  });

  it("forwards a relay's mesh.resync to host event listeners as a notice of the target host", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    const heard: Array<[string, unknown, string]> = [];
    const unsubscribe = subscribeHostEvents((method, params, hostId) => heard.push([method, params, hostId]));

    socket.receive({ jsonrpc: "2.0", method: "mesh.resync", params: { hostId: "env-9", subscriptionId: "sub-1" } });
    await settle();

    // Terminal surfaces holding a relayed PTY of that host hear it and reattach to recover missed scrollback.
    expect(heard).toContainEqual(["mesh.resync", { hostId: "env-9", subscriptionId: "sub-1" }, "env-9"]);
    unsubscribe();
    stop();
  });

  it("starts again after a failed start instead of replaying the cached rejection", async () => {
    vi.stubGlobal("WebSocket", function () {
      return new FakeSocket();
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    mocks.getPlatform.mockReset();
    mocks.getPlatform.mockRejectedValueOnce(new Error("no platform")).mockResolvedValue(fakePlatform("browser"));
    useHosts.setState({ hosts: [] });
    try {
      await expect(startRuntime()).rejects.toThrow("no platform");
      // A transient boot failure must not poison every later call: the next start runs fresh.
      const runtime = await startRuntime();
      expect(runtime.platform.kind).toBe("browser");
      runtime.stop();
    } finally {
      vi.unstubAllGlobals();
      useHosts.setState({ hosts: [] });
    }
  });

  it("drops relay subscriptions for a host once its direct connection welcomes us", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    expect(mocks.unsubscribeLiveTarget).toHaveBeenCalledWith("env-1");
    stop();
  });

  it("closes and clears stale state when the host uses another protocol", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    expect(useAppStore.getState().welcome).not.toBeNull();
    mocks.hello.mockRejectedValueOnce(new ProtocolMismatchError(1));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    socket.receive({ jsonrpc: "2.0", method: "resync", params: {} });
    await settle();

    expect(socket.readyState).toBe(3);
    expect(useAppStore.getState().status).toBe("offline");
    expect(useAppStore.getState().welcome).toBeNull();
    expect(useAppStore.getState().environments["env-1"]).toMatchObject({ status: "offline", welcome: null, projects: [], threads: {} });
    expect(useAppStore.getState().environments["env-1"]?.lastError).toContain("protocol");
    consoleError.mockRestore();
    stop();
  });
});

describe("a paired host", () => {
  const row = (status: "idle" | "working") => ({ ...detail("t1", []).summary, status });
  const event = (seq: number, status: "idle" | "working") => ({ jsonrpc: "2.0", method: "event", params: { type: "thread", seq, thread: row(status) } });
  const shown = () => useAppStore.getState().threads.t1?.status;

  it("shows the newer of the welcome and what arrived around it", async () => {
    let answer!: (value: Welcome) => void;
    const ask = () => mocks.hello.mockImplementation(() => new Promise((done) => (answer = done)));

    ask();
    const { socket, stop } = await attach("browser");
    socket.open();
    // The turn started after the host took the rows for its welcome, and the news of it came first.
    socket.receive(event(8, "working"));
    answer({ ...welcome(), seq: 7, threads: [row("idle")] });
    await settle();
    expect(shown()).toBe("working");

    // Older than a welcome that already has it.
    ask();
    socket.receive({ jsonrpc: "2.0", method: "resync", params: {} });
    socket.receive(event(10, "working"));
    answer({ ...welcome(), seq: 12, threads: [row("idle")] });
    await settle();
    expect(shown()).toBe("idle");

    stop();
  });
});

describe("connectivity events", () => {
  it("connects a saved peer host directly on boot even when the first saved host never answers", async () => {
    const sockets: FakeSocket[] = [];
    const opened: string[] = [];
    vi.stubGlobal("WebSocket", function (url: string) {
      const socket = new FakeSocket();
      sockets.push(socket);
      opened.push(new URL(url).host);
      return socket;
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    mocks.getPlatform.mockResolvedValue(fakePlatform("browser"));
    useHosts.setState({
      hosts: [
        { id: "env-1", name: "studio", url: "ws://studio:8734/ws", token: "t" },
        { id: "env-2", name: "buzzard", url: "ws://buzzard:8734/ws", token: "t" },
      ],
    });
    // Only the second host answers its hello; the first host's socket dies while connecting.
    mocks.hello.mockResolvedValueOnce({
      ...welcome(),
      host: { ...welcome().host, environmentId: "env-2", hostName: "buzzard" },
      threads: [detail("t2", []).summary],
    });
    const runtime = await startRuntime();
    try {
      sockets[0]!.close();
      sockets[1]!.open();
      await settle();

      // The peer host is fully usable on its own: open, welcomed, and its sessions listed.
      expect(useAppStore.getState().environments["env-1"]?.status).toBe("reconnecting");
      expect(useAppStore.getState().environments["env-2"]?.status).toBe("open");
      expect(useAppStore.getState().environments["env-2"]?.welcome?.host.hostName).toBe("buzzard");
      expect(useAppStore.getState().threads.t2).toBeDefined();
      expect(useAppStore.getState().threadHosts.t2).toBe("env-2");
      expect(useAppStore.getState().status).toBe("open");

      // Reconnecting the down host opens a socket for it alone, leaving the connected host's socket alone.
      const buzzardSockets = opened.filter((host) => host === "buzzard:8734").length;
      reconnectHost("env-1");
      expect(opened.filter((host) => host === "studio:8734").length).toBeGreaterThan(1);
      expect(opened.filter((host) => host === "buzzard:8734")).toHaveLength(buzzardSockets);

      // The retried host comes up on its own and welcome clears nothing on the host already open.
      sockets[sockets.length - 1]!.open();
      await settle();
      expect(useAppStore.getState().environments["env-1"]?.status).toBe("open");
      expect(useAppStore.getState().environments["env-2"]?.status).toBe("open");
      expect(useAppStore.getState().threads.t2).toBeDefined();
    } finally {
      runtime.stop();
      useHosts.setState({ hosts: [] });
      vi.unstubAllGlobals();
    }
  });

  it("reads every remote host offline as soon as the browser fires offline", async () => {
    const { socket, stop } = await attach("browser");
    socket.open();
    await settle();
    expect(useAppStore.getState().environments["env-1"]?.status).toBe("open");

    window.dispatchEvent(new Event("offline"));
    // Not after the silence limit: the connection's status listener sets the environment synchronously.
    expect(useAppStore.getState().environments["env-1"]?.status).toBe("offline");
    expect(useAppStore.getState().environments["env-1"]?.lastError).toBe("Cannot reach this computer.");
    stop();
  });

  it("notes the hello round-trip on the connection and replays the host's outbox after the welcome", async () => {
    const noteHello = vi.spyOn(Connection.prototype, "noteHelloMs");
    let pnow = 1_000;
    const perfNow = vi.spyOn(performance, "now").mockImplementation(() => pnow);
    mocks.hello.mockImplementationOnce(() => {
      // The host takes 250ms to answer its hello.
      pnow = 1_250;
      return Promise.resolve(welcome());
    });
    const { socket, stop } = await attach("browser");
    try {
      // Nothing has welcomed us yet, so nothing has replayed.
      expect(mocks.replayHost).not.toHaveBeenCalled();
      socket.open();
      await settle();
      expect(noteHello).toHaveBeenCalledWith(250);
      expect(mocks.replayHost).toHaveBeenCalledTimes(1);
      expect(mocks.replayHost).toHaveBeenCalledWith("env-1", expect.any(Object));
    } finally {
      perfNow.mockRestore();
      noteHello.mockRestore();
      stop();
    }
  });

  it("throttles repeated focus events into a single connection check", async () => {
    const sent: string[] = [];
    const origSend = FakeSocket.prototype.send;
    FakeSocket.prototype.send = function (this: FakeSocket, data?: string) {
      if (typeof data === "string") sent.push(data);
      return origSend.call(this);
    };
    let now = 100_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const { socket, stop } = await attach("browser");
    const checkPings = () =>
      sent
        .map((raw) => JSON.parse(raw) as { id?: unknown; method?: string })
        .filter((frame) => frame.method === "ping" && typeof frame.id === "string");
    try {
      socket.open();
      await settle();

      window.dispatchEvent(new Event("focus"));
      expect(checkPings()).toHaveLength(1);
      socket.receive({ jsonrpc: "2.0", id: checkPings()[0]!.id, result: "pong" });

      // A wake storm of focus events inside the throttle window sends no further check.
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
      expect(checkPings()).toHaveLength(1);

      // Once the window has passed, the next focus checks again.
      now += 2_500;
      window.dispatchEvent(new Event("focus"));
      expect(checkPings()).toHaveLength(2);
      socket.receive({ jsonrpc: "2.0", id: checkPings()[1]!.id, result: "pong" });
    } finally {
      FakeSocket.prototype.send = origSend;
      visibility.mockRestore();
      dateNow.mockRestore();
      stop();
    }
  });

  it("reconnects a down host on focus without resetting its backoff clock", async () => {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("WebSocket", function () {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    let now = 100_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    mocks.getPlatform.mockResolvedValue(fakePlatform("browser"));
    useHosts.setState({ hosts: [{ id: "env-1", name: "studio", url: "ws://studio:8734/ws", token: "t" }] });
    const runtime = await startRuntime();
    try {
      sockets[0]!.open();
      await settle();
      expect(useAppStore.getState().environments["env-1"]?.status).toBe("open");

      // The host drops; the connection backs off rather than giving up at once.
      now += 10_000;
      sockets[0]!.close();
      expect(useAppStore.getState().environments["env-1"]?.status).toBe("reconnecting");

      // A focus event reconnects at once, but on the same backoff clock: the attempt counter is not reset.
      window.dispatchEvent(new Event("focus"));
      expect(sockets).toHaveLength(2);
      sockets[1]!.close();
      now += 7_000;
      window.dispatchEvent(new Event("focus"));
      expect(sockets).toHaveLength(3);
      sockets[2]!.close();
      // Three failed attempts on a clock that started at the first drop read offline now; a reset clock would
      // still be on its first attempt and read reconnecting.
      expect(useAppStore.getState().environments["env-1"]?.status).toBe("offline");
    } finally {
      visibility.mockRestore();
      dateNow.mockRestore();
      runtime.stop();
      useHosts.setState({ hosts: [] });
      vi.unstubAllGlobals();
    }
  });
});

describe("outbox replay handlers", () => {
  const row = (patch: Partial<OutboxRow>): OutboxRow => ({
    commandId: "cmd-1",
    hostId: "env-1",
    method: "message.send",
    params: {},
    threadId: "t1",
    provisionalKey: null,
    doc: null,
    files: [],
    createdAt: 1,
    attempts: 0,
    lastError: null,
    ...patch,
  });
  const doc = (text: string) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

  it("marks a sent message dispatched, leaving the thread and the selection alone", () => {
    usePendingSends
      .getState()
      .add({ threadId: "t1", text: "hi", after: 0, commandId: "cmd-1", hostId: "env-1", durable: true });
    outboxReplayHandlers().onSent(row({}), { ok: true });
    const sends = usePendingSends.getState().byThread.t1 ?? [];
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ commandId: "cmd-1", durable: false });
    expect(useSelection.getState().threadId).toBeNull();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("lands a sent threads.create on the thread the host made and follows it from Home", () => {
    const key = usePendingSends
      .getState()
      .begin({ text: "start", after: 0, harness: "claude", name: "Claude", commandId: "cmd-2", hostId: "env-1", durable: true });
    const created = detail("t-new", []).summary;
    outboxReplayHandlers().onSent(
      row({ commandId: "cmd-2", method: "threads.create", threadId: null, provisionalKey: key }),
      created,
    );
    // Selecting it marks it read, so only its identity is compared, not the whole summary.
    expect(useAppStore.getState().threads["t-new"]).toMatchObject({ id: "t-new", title: "Thread t-new" });
    expect(usePendingSends.getState().starting).toBeNull();
    expect(usePendingSends.getState().byThread[key]).toBeUndefined();
    expect(usePendingSends.getState().byThread["t-new"]?.[0]).toMatchObject({
      commandId: "cmd-2",
      threadId: "t-new",
      durable: false,
    });
    expect(useSelection.getState().threadId).toBe("t-new");
  });

  it("marks a deferred row's error on its pending send", () => {
    usePendingSends
      .getState()
      .add({ threadId: "t1", text: "hi", after: 0, commandId: "cmd-6", hostId: "env-1", durable: true });
    outboxReplayHandlers().onDeferred?.(row({ commandId: "cmd-6" }), new Error("socket dropped"));
    expect(usePendingSends.getState().byThread.t1?.[0]?.failed).toBe("socket dropped");
  });

  it("puts a refused message back in its thread's saved draft when that thread is not on screen", () => {
    useAppStore.getState().applyEnvironmentEvent("env-1", { type: "thread", seq: 0, thread: detail("t1", []).summary });
    usePendingSends
      .getState()
      .add({ threadId: "t1", text: "refused words", after: 0, commandId: "cmd-3", hostId: "env-1", durable: true });
    writeDraft(localDrafts(), "t1", "typed since");
    outboxReplayHandlers().onRefused(row({ commandId: "cmd-3", doc: doc("refused words") }), new RpcError("host said no", "unknown"));
    expect(usePendingSends.getState().byThread.t1).toBeUndefined();
    const saved = readDraft(localDrafts(), "t1");
    // The refused document goes back in front of what was typed since.
    expect(saved).toContain("refused words");
    expect(saved).toContain("typed since");
    expect(saved.indexOf("refused words")).toBeLessThan(saved.indexOf("typed since"));
    expect(mocks.error).toHaveBeenCalledWith("Could not send the message", { description: "host said no" });
  });

  it("puts a refused send back in the new-session box when its thread is gone", () => {
    // The thread was deleted while the send was queued, and Home is on screen.
    outboxReplayHandlers().onRefused(row({ commandId: "cmd-4", threadId: "t-gone", doc: doc("orphaned") }), new RpcError("gone", "unknown"));
    const pending = useComposerDraft.getState().pending[NEW_SESSION_DRAFT] ?? [];
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ kind: "message", doc: doc("orphaned") });
    expect(mocks.error).toHaveBeenCalledWith("Could not send the message", { description: "gone" });
  });

  it("abandons a refused start and returns its document to the saved new-session draft", () => {
    const key = usePendingSends
      .getState()
      .begin({ text: "start", after: 0, harness: "claude", name: "Claude", commandId: "cmd-5", hostId: "env-1", durable: true });
    // Another session is on screen, so the document goes to the saved draft the Home composer reads.
    useAppStore.getState().applyEnvironmentEvent("env-1", { type: "thread", seq: 0, thread: detail("t1", []).summary });
    useSelection.setState({ threadId: "t1" });
    outboxReplayHandlers().onRefused(
      row({ commandId: "cmd-5", method: "threads.create", threadId: null, provisionalKey: key, doc: doc("first words") }),
      new RpcError("no capacity", "unknown"),
    );
    expect(usePendingSends.getState().starting).toBeNull();
    expect(usePendingSends.getState().byThread[key]).toBeUndefined();
    expect(readDraft(localDrafts(), null)).toContain("first words");
    expect(mocks.error).toHaveBeenCalledWith("Could not start the session", { description: "no capacity" });
  });
});

describe("createAwayClock", () => {
  it.each([
    { answer: "env-2", follows: true, what: "follows a desktop that moved once its old address stops answering, keeping its session open" },
    { answer: "env-9", follows: false, what: "never takes a saved token to an address another machine answers at" },
  ])("$what", async ({ answer, follows }) => {
    const opened: string[] = [];
    vi.stubGlobal("WebSocket", function (url: string) {
      const socket = new FakeSocket();
      opened.push(new URL(url).host);
      // Only this window's own host and the moved desktop's new address answer.
      setTimeout(() => (url.includes("100.64.0.7:50000") ? socket.close() : socket.open()), 0);
      return socket;
    });
    const asked = vi.fn((url: string) =>
      url === "https://buzzard.tail.ts.net:8734/.well-known/m4code/host"
        ? Promise.resolve(new Response(JSON.stringify({ environmentId: answer })))
        : Promise.reject(new Error("offline")));
    vi.stubGlobal("fetch", asked);
    mocks.getPlatform.mockResolvedValue(fakePlatform("desktop"));
    useHosts.setState({ hosts: [{ id: "env-2", name: "buzzard", url: "ws://100.64.0.7:50000/ws", token: "t" }] });
    const moved = welcome();
    mocks.hello.mockResolvedValue({ ...moved, host: { ...moved.host, environmentId: "env-2", hostName: "buzzard" } });
    mocks.hello.mockResolvedValueOnce({
      ...welcome(),
      peers: [{ hostId: "env-2", hostName: "buzzard", address: "https://buzzard.tail.ts.net:8734", linked: true, reachable: true, lastReachedAt: 1, lastError: null, viaHostId: null, clients: [], threads: [] }],
    });
    const runtime = await startRuntime();
    try {
      const store = useAppStore.getState();
      store.applyEnvironmentEvent("env-2", { type: "thread", seq: 0, thread: detail("t2", []).summary });
      useSelection.setState({ threadId: "t2" });
      if (!follows) {
        await vi.waitFor(() => expect(asked).toHaveBeenCalledWith(expect.stringContaining("buzzard.tail"), expect.anything()), { timeout: 12_000 });
        await settle();
        expect(opened).not.toContain("buzzard.tail.ts.net:8734");
        expect(useHosts.getState().hosts[0]!.url).toBe("ws://100.64.0.7:50000/ws");
        return;
      }
      await vi.waitFor(() => expect(opened).toContain("buzzard.tail.ts.net:8734"), { timeout: 12_000 });
      expect(useSelection.getState().threadId).toBe("t2");
      expect(useHosts.getState().hosts[0]).toMatchObject({ id: "env-2", url: "wss://buzzard.tail.ts.net:8734/ws", token: "t" });
    } finally {
      runtime.stop();
      useHosts.setState({ hosts: [] });
      vi.unstubAllGlobals();
    }
  }, 15_000);

  it("asks for a reload only when the app comes back after being out of sight long enough", () => {
    let now = 0;
    const away = createAwayClock(() => now);
    expect(away.visible(true)).toBe(false);

    away.visible(false);
    now += RESUME_RELOAD_AFTER_MS - 1;
    expect(away.visible(true)).toBe(false);

    away.visible(false);
    now += 1_000;
    // A second hidden report while still away keeps the first time it went out of sight.
    away.visible(false);
    now += RESUME_RELOAD_AFTER_MS - 1_000;
    expect(away.visible(true)).toBe(true);
    expect(away.visible(true)).toBe(false);
  });
});

describe("session cache pruning", () => {
  it("prunes a forgotten host's cached sessions without wiping its durable outbox", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeSocket[] = [];
      vi.stubGlobal("WebSocket", function () {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      });
      vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
      mocks.getPlatform.mockReset().mockResolvedValue(fakePlatform("browser"));
      useHosts.setState({ hosts: [{ id: "env-1", name: "studio", url: "ws://studio:8734/ws", token: "t" }] });
      const runtime = await startRuntime();
      sockets[0]!.open();
      await vi.advanceTimersByTimeAsync(100);
      expect(useAppStore.getState().environments["env-1"]?.welcome).not.toBeNull();

      // The first save (2s after the welcome settled the environment list) remembers env-1.
      await vi.advanceTimersByTimeAsync(2_100);
      // A host this client remembers from an earlier session, now named by no host list and no peer list.
      rememberHost("env-prune", "buzzard", []);
      expect(rememberedHosts()["env-prune"]).toBeDefined();

      // Any environments change schedules the next save, which prunes the forgotten host from the cache...
      useAppStore.getState().upsertEnvironment({ id: "env-1", status: "open" });
      mocks.clearHostOutbox.mockClear();
      await vi.advanceTimersByTimeAsync(2_100);

      expect(rememberedHosts()["env-prune"]).toBeUndefined();
      // ...but its unsent messages survive a flickering peer list: only an explicit disconnect wipes them.
      expect(mocks.clearHostOutbox).not.toHaveBeenCalledWith("env-prune");
      forgetHost("env-prune");
      runtime.stop();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      useHosts.setState({ hosts: [] });
    }
  });
});

describe("remembering a desktop that is away", () => {
  const summary = (id: string) => detail(id, []).summary;
  const replica = (id: string, change: Partial<Replica>): Replica => ({
    hostId: "env-away",
    hostName: "buzzard",
    id,
    version: 2,
    guard: 1,
    contentVersion: 1,
    floor: 0,
    projectName: null,
    summary: summary(id),
    ...change,
  });
  const install = (rows: Replica[]) => {
    for (const row of rows) replicas.set(replicaKey(row.hostId, row.id), row);
    refreshReplicas();
  };

  async function start(hosts: string[]) {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("WebSocket", function () {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    mocks.getPlatform.mockReset().mockResolvedValue(fakePlatform("browser"));
    useHosts.setState({ hosts: hosts.map((id) => ({ id, name: id, url: `ws://${id}:8734/ws`, token: "t" })), dismissedPeerIds: [] });
    refreshReplicas();
    return { runtime: await startRuntime(), sockets };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    replicas.clear();
    return () => {
      replicas.clear();
      forgetHost("env-away");
      vi.useRealTimers();
      vi.unstubAllGlobals();
      useHosts.setState({ hosts: [], dismissedPeerIds: [] });
      refreshReplicas();
    };
  });

  it("lists a session closed while its desktop was away as closed from the next start's first paint", async () => {
    rememberHost("env-away", "buzzard", [summary("closed"), summary("deleted"), summary("open"), { ...summary("newer"), lastActivity: 9 }], "laptop");
    const first = await start(["env-away"]);
    expect(useAppStore.getState().threads.closed?.closedAt).toBeNull();
    // The replicas load after the first paint, with what another desktop passed on.
    install([
      replica("closed", { summary: { ...summary("closed"), closedAt: 7 } }),
      replica("deleted", { summary: null }),
      replica("newer", { summary: { ...summary("newer"), closedAt: 3 } }),
    ]);
    await vi.advanceTimersByTimeAsync(2_100);
    first.runtime.stop();

    replicas.clear();
    const second = await start(["env-away"]);
    const { threads } = useAppStore.getState();
    expect(threads.closed?.closedAt).toBe(7);
    expect(threads.deleted).toBeUndefined();
    expect(threads.open?.closedAt).toBeNull();
    // What this client saw itself after the replica was made still stands.
    expect(threads.newer?.closedAt).toBeNull();
    expect(rememberedHosts()["env-away"]).toMatchObject({ name: "buzzard", machine: "laptop" });
    second.runtime.stop();
  });

  it("keeps a disconnected desktop's sessions as they were", async () => {
    rememberHost("env-away", "buzzard", [summary("kept")]);
    const { runtime } = await start(["env-1"]);
    useHosts.setState({ dismissedPeerIds: ["env-away"] });
    refreshReplicas();
    expect(useAppStore.getState().threads.kept).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(rememberedHosts()["env-away"]?.threads.map((thread) => thread.id)).toEqual(["kept"]);
    runtime.stop();
  });

  it("goes by a connected desktop's own list over a replica that lags behind it", async () => {
    mocks.hello.mockReset().mockResolvedValue({
      ...welcome(),
      host: { ...welcome().host, environmentId: "env-away" },
      threads: [{ ...summary("live"), closedAt: 8 }],
    });
    const { runtime, sockets } = await start(["env-away"]);
    sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(100);
    install([replica("live", {})]);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(rememberedHosts()["env-away"]?.threads.map((thread) => thread.closedAt)).toEqual([8]);
    runtime.stop();
  });
});
