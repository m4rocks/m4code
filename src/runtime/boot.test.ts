import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Platform, PlatformKind } from "@/platform";
import type { Entry } from "@/protocol/Entry";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadState } from "@/protocol/ThreadState";
import type { Welcome } from "@/protocol/Welcome";

import { attachRuntime, createAwayClock, RESUME_RELOAD_AFTER_MS, startRuntime } from "./boot";
import { useHosts } from "./hosts";
import { Connection, ProtocolMismatchError, type SocketLike } from "./rpc";
import { useSelection } from "./selection";
import { useAppStore } from "./store";

const mocks = vi.hoisted(() => ({
  hello: vi.fn(),
  getThread: vi.fn(),
  unsubscribeThread: vi.fn(),
  triageThread: vi.fn(),
  getPlatform: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("@/runtime/api", () => ({
  api: {
    hello: (identity: unknown) => mocks.hello(identity),
    getThread: (id: string) => mocks.getThread(id),
    unsubscribeThread: (id: string) => mocks.unsubscribeThread(id),
    triageThread: (id: string, action: string) => mocks.triageThread(id, action),
    setVisibility: () => Promise.resolve(null),
  },
  setConnection: () => undefined,
  registerConnection: () => undefined,
  rekeyConnection: () => undefined,
  unregisterConnection: () => undefined,
}));

vi.mock("@/platform", () => ({ getPlatform: () => mocks.getPlatform() }));
vi.mock("./relay", () => ({ startRelay: () => () => {}, clearRemoteCheckpoints: () => {} }));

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
    window: null,
    registerShortcuts: null,
    onNativeShortcut: null,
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

/** One attached connection, with a socket a test can drive from the host's side. */
function attach(kind: PlatformKind) {
  const sockets: FakeSocket[] = [];
  const connection = new Connection({
    url: "ws://127.0.0.1:8734/ws",
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    pingEvery: 60_000,
    silenceLimit: 60_000,
  });
  const detach = attachRuntime(fakePlatform(kind), connection);
  connection.connect();
  const socket = sockets[0];
  return {
    connection,
    socket,
    stop: () => {
      detach();
      connection.close();
    },
  };
}

function settle(): Promise<void> {
  return new Promise((done) => setTimeout(done, 0));
}

beforeEach(() => {
  mocks.hello.mockReset().mockResolvedValue(welcome());
  mocks.getThread.mockReset().mockImplementation((id: string) => Promise.resolve(detail(id, [{ User: "hi" }])));
  mocks.unsubscribeThread.mockReset().mockResolvedValue(null);
  mocks.triageThread.mockReset().mockResolvedValue(null);
  mocks.notify.mockReset();
  useSelection.setState({ threadId: null });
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
  });
});

describe("runtime wiring", () => {
  it("reloads the workspace when the host says this client lagged", async () => {
    const { socket, stop } = attach("browser");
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

  it("names a phone the way a manual pairing does, so it is recognisable on hosts it pairs with by itself", async () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      );
    const { socket, stop } = attach("mobile");
    socket.open();
    await settle();

    expect(mocks.hello).toHaveBeenCalledWith({ clientKind: "mobile", clientId: expect.any(String), deviceName: "Safari on iPhone" });
    stop();
    agent.mockRestore();
  });

  it("shows a notification itself in a browser only while the app is hidden", async () => {
    const { socket, stop } = attach("browser");
    socket.open();
    const visibility = vi.spyOn(document, "visibilityState", "get");

    visibility.mockReturnValue("visible");
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "notify", threadId: "t1", title: "Done", body: "The turn finished", kind: "done" },
    });
    expect(mocks.notify).not.toHaveBeenCalled();

    visibility.mockReturnValue("hidden");
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "notify", threadId: "t1", title: "Done", body: "The turn finished", kind: "done" },
    });
    expect(mocks.notify).toHaveBeenCalledWith("Done", "The turn finished");

    visibility.mockRestore();
    stop();
  });

  it("leaves notifications to the desktop shell, which shows them natively", async () => {
    const { socket, stop } = attach("desktop");
    socket.open();
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "notify", threadId: "t1", title: "Done", body: "The turn finished", kind: "done" },
    });

    expect(mocks.notify).not.toHaveBeenCalled();
    stop();
  });

  it("drops the selection when the host removes the thread it points at", async () => {
    const { socket, stop } = attach("browser");
    socket.open();
    useSelection.setState({ threadId: "t1" });

    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "threadRemoved", seq: 2, id: "t1" } });

    expect(useSelection.getState().threadId).toBeNull();
    stop();
  });

  it("closes and clears stale state when the host uses another protocol", async () => {
    useAppStore.setState({ environments: {}, primaryHostId: null });
    useAppStore.getState().applyWelcome(welcome());
    mocks.hello.mockRejectedValueOnce(new ProtocolMismatchError(1));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { socket, connection, stop } = attach("browser");

    socket.open();
    await settle();

    expect(connection.getStatus()).toBe("offline");
    expect(useAppStore.getState().welcome).toBeNull();
    expect(useAppStore.getState().environments).toEqual({});
    consoleError.mockRestore();
    stop();
  });
});

describe("a paired host", () => {
  const row = (status: "idle" | "working") => ({ ...detail("t1", []).summary, status });
  const event = (seq: number, status: "idle" | "working") => ({ jsonrpc: "2.0", method: "event", params: { type: "thread", seq, thread: row(status) } });
  const shown = () => useAppStore.getState().threads.t1?.status;

  it("shows the newer of the welcome and what arrived around it", async () => {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("WebSocket", function () {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    mocks.getPlatform.mockResolvedValue(fakePlatform("browser"));
    useAppStore.setState({ environments: {}, primaryHostId: null, threadHosts: {} });
    useHosts.setState({ hosts: [{ id: "env-1", name: "studio", url: "ws://studio:8734/ws", token: "t" }] });
    let answer!: (value: Welcome) => void;
    const ask = () => mocks.hello.mockImplementation(() => new Promise((done) => (answer = done)));
    const wait = () => new Promise((done) => setTimeout(done, 80));

    ask();
    const runtime = await startRuntime();
    sockets[0].open();
    // The turn started after the host took the rows for its welcome, and the news of it came first.
    sockets[0].receive(event(8, "working"));
    answer({ ...welcome(), seq: 7, threads: [row("idle")] });
    await wait();
    expect(shown()).toBe("working");

    // Older than a welcome that already has it.
    ask();
    sockets[0].receive({ jsonrpc: "2.0", method: "resync", params: {} });
    sockets[0].receive(event(10, "working"));
    answer({ ...welcome(), seq: 12, threads: [row("idle")] });
    await wait();
    expect(shown()).toBe("idle");
    sockets[0].receive(event(11, "working"));
    await wait();
    expect(shown()).toBe("idle");

    // The host restarted, and counts from the start.
    ask();
    sockets[0].close();
    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 2_000 });
    sockets[1].open();
    sockets[1].receive(event(3, "working"));
    answer({ ...welcome(), seq: 2, threads: [row("idle")] });
    await wait();
    expect(shown()).toBe("working");

    runtime.stop();
    useHosts.setState({ hosts: [] });
    vi.unstubAllGlobals();
  });
});

describe("createAwayClock", () => {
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
