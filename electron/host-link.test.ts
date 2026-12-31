import { describe, expect, it, vi } from "vite-plus/test";

import type { Event } from "@/protocol/Event";
import type { UpdateState } from "@/protocol/UpdateState";

import { Attention, type IdleState } from "./attention.ts";
import { followHost, HostMirror, type HostState } from "./host-link.ts";
import { ShellUpdater } from "./update/updater.ts";

const row = (id: string, status: "working" | "idle" | "needsYou" | "starting") => ({ id, title: `T ${id}`, status });
const thread = (id: string, status: "working" | "idle" | "needsYou" | "starting") => ({ type: "thread", seq: 1, thread: row(id, status) }) as unknown as Event;

describe("HostMirror", () => {
  it("names the working, needsYou and starting sessions as rows come, change and go", () => {
    const mirror = new HostMirror();
    mirror.welcome({ threads: [row("a", "working"), row("b", "needsYou"), row("c", "starting"), row("d", "idle")], settings: {} });
    expect(mirror.state).toEqual({ working: ["T a", "T b", "T c"], closeToTray: true, autoResumeOnStartup: false });
    expect(mirror.event(thread("d", "working"))).toBe(true);
    expect(mirror.state.working).toEqual(["T a", "T b", "T c", "T d"]);
    mirror.event({ type: "threadRemoved", seq: 2, id: "a" });
    mirror.event(thread("b", "idle"));
    mirror.event(thread("c", "idle"));
    mirror.event(thread("d", "idle"));
    expect(mirror.state.working).toEqual([]);
  });

  it("follows the close-to-tray and auto-resume settings and leaves other events alone", () => {
    const mirror = new HostMirror();
    mirror.event({ type: "settings", settings: { close_to_tray: false, auto_resume_on_startup: true } });
    expect([mirror.state.closeToTray, mirror.state.autoResumeOnStartup]).toEqual([false, true]);
    expect(mirror.event({ type: "usage", windows: [] })).toBe(false);
    mirror.welcome({ threads: [], settings: { close_to_tray: true, auto_resume_on_startup: true } });
    expect([mirror.state.closeToTray, mirror.state.autoResumeOnStartup]).toEqual([true, true]);
    mirror.event({ type: "settings", settings: { close_to_tray: true, auto_resume_on_startup: false } });
    expect([mirror.state.closeToTray, mirror.state.autoResumeOnStartup]).toEqual([true, false]);
  });
});

/** The slice of a socket followHost uses, driven by hand. */
class FakeSocket {
  readyState = 0;
  readonly sent: string[] = [];
  readonly listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
  readonly url: URL;

  constructor(url: URL) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.fire("close", {});
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const all = this.listeners.get(type) ?? [];
    all.push(listener);
    this.listeners.set(type, all);
  }

  fire(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.readyState = 1;
    this.fire("open", {});
  }

  /** Delivers a host-to-client message, as the socket would. */
  receive(message: unknown): void {
    this.fire("message", { data: JSON.stringify(message) });
  }

  /** Answers a JSON-RPC request the shell sent, by its id. */
  respond(id: number, result: unknown = null): void {
    this.receive({ jsonrpc: "2.0", id, result });
  }

  methods(): string[] {
    return this.sent.map((line) => (JSON.parse(line) as { method: string }).method);
  }

  params(at: number): unknown {
    return (JSON.parse(this.sent[at]!) as { params: unknown }).params;
  }

  /** The id of the message at `at`, for answering it. */
  idAt(at: number): number {
    return (JSON.parse(this.sent[at]!) as { id: number }).id;
  }

  /** Every sent message parsed. */
  get parsed(): { id?: number; method?: string; params?: unknown }[] {
    return this.sent.map((line) => JSON.parse(line) as { id?: number; method?: string; params?: unknown });
  }
}

const connection = { url: "ws://127.0.0.1:9/ws", token: "t", attached: false };

const harness = () => {
  const sockets: FakeSocket[] = [];
  const openSocket = (url: URL): WebSocket => {
    const socket = new FakeSocket(url);
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  return { sockets, openSocket };
};

describe("followHost resync", () => {
  it("asks for the full welcome on a forced resync, omitting the boot token and sequence", () => {
    const { sockets, openSocket } = harness();
    const seen: HostState[] = [];
    const stop = followHost(connection, (next) => void seen.push(next), undefined, openSocket);
    const socket = sockets[0]!;
    socket.open();
    socket.receive({
      jsonrpc: "2.0",
      id: socket.idAt(0),
      result: { threads: [row("a", "working")], settings: {}, bootId: "b1", seq: 7 },
    });
    expect(seen.at(-1)?.working).toEqual(["T a"]);
    socket.receive({ jsonrpc: "2.0", method: "resync", params: {} });
    expect(socket.methods()).toEqual(["host.hello", "host.hello"]);
    expect(socket.params(1)).not.toHaveProperty("ifBootId");
    expect(socket.params(1)).not.toHaveProperty("ifSeq");
    socket.respond(socket.idAt(1), { threads: [row("b", "working")], settings: {}, bootId: "b1", seq: 7 });
    expect(seen.at(-1)?.working).toEqual(["T b"]);
    stop();
  });
});

describe("followHost attention", () => {
  it("reports the attention on each socket and on every change", () => {
    vi.useFakeTimers();
    try {
      const state = { focused: false, idle: "active" as IdleState };
      const attention = new Attention({ focused: () => state.focused, idleState: () => state.idle });
      const { sockets, openSocket } = harness();
      const stop = followHost(connection, () => undefined, attention, openSocket);
      const first = sockets[0]!;
      first.open();
      expect(first.methods()).toEqual(["host.hello", "host.visibility"]);
      expect(first.params(1)).toEqual({ visible: false, active: true });
      // A change while connected is reported at once.
      state.focused = true;
      attention.refresh();
      expect(first.params(2)).toEqual({ visible: true, active: true });
      // A change while disconnected sends nothing; the next socket reports the current state again. The window is
      // still in front but idle, so the shell reports not visible: the phone must hear it.
      first.close();
      state.idle = "idle";
      attention.refresh();
      expect(first.sent).toHaveLength(3);
      vi.advanceTimersByTime(1000);
      const second = sockets[1]!;
      second.open();
      expect(second.methods()).toEqual(["host.hello", "host.visibility"]);
      expect(second.params(1)).toEqual({ visible: false, active: false });
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no visibility when no attention is given", () => {
    const { sockets, openSocket } = harness();
    const stop = followHost(connection, () => undefined, undefined, openSocket);
    sockets[0]!.open();
    expect(sockets[0]!.methods()).toEqual(["host.hello"]);
    stop();
  });
});

function makeShellUpdater(over: {
  canUpdate?: boolean;
  check?: () => Promise<string | null>;
  install?: () => Promise<void>;
} = {}) {
  return new ShellUpdater({
    updater: {
      check: over.check ?? (async () => "2.0.0"),
      install: over.install ?? (async () => undefined),
    },
    version: "1.0.0",
    canUpdate: over.canUpdate ?? true,
    now: () => 1_000,
  });
}

const updateCommand = (command: "check" | "install" | "cancel", requestId: string): Event =>
  ({ type: "updateCommand", command, requestId }) as unknown as Event;

describe("followHost updates", () => {
  it("reports update state on open and on every change", async () => {
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater();
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    // hello, then the initial update.report.
    expect(socket.methods()).toEqual(["host.hello", "update.report"]);
    expect(socket.params(1)).toEqual({ state: updates.current() });
    // A state change while connected sends another report.
    await updates.check();
    const reports = socket.parsed.filter((m) => m.method === "update.report");
    expect(reports).toHaveLength(3); // initial + checking + ready
    expect((reports[2]!.params as { state: UpdateState }).state.status).toBe("ready");
    stop();
  });

  it("sends no update.report when no updates are given", () => {
    const { sockets, openSocket } = harness();
    const stop = followHost(connection, () => undefined, undefined, openSocket);
    sockets[0]!.open();
    expect(sockets[0]!.methods()).toEqual(["host.hello"]);
    stop();
  });

  it("answers an updateCommand check with the new state and replyTo", async () => {
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater({ check: async () => "2.0.0" });
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ jsonrpc: "2.0", method: "event", params: updateCommand("check", "req-1") });
    await vi.waitFor(() => {
      const reports = socket.parsed.filter((m) => m.method === "update.report");
      expect(reports.some((m) => (m.params as { replyTo?: string }).replyTo === "req-1")).toBe(true);
    });
    const ack = socket.parsed.find((m) => (m.params as { replyTo?: string }).replyTo === "req-1")!;
    expect((ack.params as { state: UpdateState }).state.status).toBe("ready");
    expect((ack.params as { state: UpdateState }).state.availableVersion).toBe("2.0.0");
    stop();
  });

  it("answers an updateCommand check error with replyError when the build cannot update", async () => {
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater({ canUpdate: false });
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ jsonrpc: "2.0", method: "event", params: updateCommand("check", "req-2") });
    await vi.waitFor(() => {
      const reports = socket.parsed.filter((m) => m.method === "update.report");
      expect(
        reports.some((m) => (m.params as { replyError?: string }).replyError === "Check for updates from an installed desktop build."),
      ).toBe(true);
    });
    const ack = socket.parsed.find((m) => (m.params as { replyError?: string }).replyError !== undefined)!;
    expect((ack.params as { replyTo?: string }).replyTo).toBe("req-2");
    stop();
  });

  it("answers an updateCommand cancel with the cancelled state and replyTo", async () => {
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater();
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    // Get into waitingForIdle first.
    await updates.check();
    updates.onHostState({ working: ["T a"], closeToTray: true, autoResumeOnStartup: false });
    await updates.install();
    expect(updates.current().status).toBe("waitingForIdle");
    socket.receive({ jsonrpc: "2.0", method: "event", params: updateCommand("cancel", "req-3") });
    await vi.waitFor(() => {
      const reports = socket.parsed.filter((m) => m.method === "update.report");
      expect(reports.some((m) => (m.params as { replyTo?: string }).replyTo === "req-3")).toBe(true);
    });
    const ack = socket.parsed.find((m) => (m.params as { replyTo?: string }).replyTo === "req-3")!;
    expect((ack.params as { state: UpdateState }).state.status).toBe("ready");
    stop();
  });

  it("flushes the installing state before the background install runs", async () => {
    const order: string[] = [];
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater({
      install: async () => {
        order.push("install");
      },
    });
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    await updates.check();
    updates.onHostState({ working: [], closeToTray: true, autoResumeOnStartup: false });
    socket.receive({ jsonrpc: "2.0", method: "event", params: updateCommand("install", "req-4") });
    // The beforeInstall hook sends update.report with replyTo and waits for the host's answer.
    // (The onChange subscription also sends a plain report; the hook's carries replyTo.)
    await vi.waitFor(() => {
      const ack = socket.parsed.find(
        (m) =>
          m.method === "update.report" &&
          (m.params as { state: UpdateState }).state.status === "installing" &&
          (m.params as { replyTo?: string }).replyTo === "req-4",
      );
      expect(ack).toBeDefined();
    });
    // The host has not answered yet, so the install has not started.
    expect(order).toEqual([]);
    const ack = socket.parsed.find(
      (m) =>
        m.method === "update.report" &&
        (m.params as { state: UpdateState }).state.status === "installing" &&
        (m.params as { replyTo?: string }).replyTo === "req-4",
    )!;
    socket.respond(ack.id!, null);
    await vi.waitFor(() => expect(order).toEqual(["install"]));
    await updates.whenSettled();
    stop();
  });

  it("sends the replyTo ack itself when install defers to waitingForIdle", async () => {
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater();
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    await updates.check();
    updates.onHostState({ working: ["T a"], closeToTray: true, autoResumeOnStartup: false });
    socket.receive({ jsonrpc: "2.0", method: "event", params: updateCommand("install", "req-5") });
    await vi.waitFor(() => {
      const reports = socket.parsed.filter((m) => m.method === "update.report");
      const ack = reports.find((m) => (m.params as { replyTo?: string }).replyTo === "req-5");
      expect(ack).toBeDefined();
      expect((ack!.params as { state: UpdateState }).state.status).toBe("waitingForIdle");
    });
    stop();
  });

  it("feeds host state changes from welcome and events into the shell updater", async () => {
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater();
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    // The welcome with a working thread feeds onHostState.
    socket.respond(socket.idAt(0), {
      threads: [row("a", "working")],
      settings: { auto_resume_on_startup: false },
    });
    await updates.check();
    // With a working session and autoResume off, install defers.
    const state = await updates.install();
    expect(state.status).toBe("waitingForIdle");
    expect(state.waitingSessions).toBe(1);
    stop();
  });

  it("rejects an unknown updateCommand with replyError and never installs", async () => {
    const installed: string[] = [];
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater({
      install: async () => {
        installed.push("yes");
      },
    });
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    await updates.check();
    // Send an unknown command string.
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "updateCommand", command: "destroy", requestId: "req-x" },
    });
    await vi.waitFor(() => {
      const ack = socket.parsed.find((m) => (m.params as { replyTo?: string }).replyTo === "req-x");
      expect(ack).toBeDefined();
      expect((ack!.params as { replyError?: string }).replyError).toBe("Unknown update command.");
    });
    expect(installed).toEqual([]);
    // State was not mutated.
    expect(updates.current().status).toBe("ready");
    stop();
  });

  it("rejects an updateCommand with a missing or empty requestId", async () => {
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater();
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    const before = socket.sent.length;
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "updateCommand", command: "install", requestId: "" },
    });
    socket.receive({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "updateCommand", command: "install" },
    });
    // No reply is sent for invalid requestIds.
    await new Promise((r) => setImmediate(r));
    expect(socket.sent.length).toBe(before);
    stop();
  });

  it("aborts the install when the socket closes before the host answers the report", async () => {
    const installed: string[] = [];
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater({
      install: async () => {
        installed.push("yes");
      },
    });
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    await updates.check();
    updates.onHostState({ working: [], closeToTray: true, autoResumeOnStartup: false });
    socket.receive({ jsonrpc: "2.0", method: "event", params: updateCommand("install", "req-close") });
    // Wait for the installing report with replyTo to be sent.
    await vi.waitFor(() => {
      const ack = socket.parsed.find(
        (m) => m.method === "update.report" && (m.params as { replyTo?: string }).replyTo === "req-close",
      );
      expect(ack).toBeDefined();
    });
    // Close the socket before answering; the beforeInstall hook must reject and abort the install.
    socket.close();
    await vi.waitFor(() => {
      expect(updates.current().status).toBe("ready");
    });
    expect(installed).toEqual([]);
    stop();
  });

  it("aborts the install when the host answers the report with a JSON-RPC error", async () => {
    const installed: string[] = [];
    const { sockets, openSocket } = harness();
    const updates = makeShellUpdater({
      install: async () => {
        installed.push("yes");
      },
    });
    const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
    const socket = sockets[0]!;
    socket.open();
    await updates.check();
    updates.onHostState({ working: [], closeToTray: true, autoResumeOnStartup: false });
    socket.receive({ jsonrpc: "2.0", method: "event", params: updateCommand("install", "req-err") });
    await vi.waitFor(() => {
      const ack = socket.parsed.find(
        (m) => m.method === "update.report" && (m.params as { replyTo?: string }).replyTo === "req-err",
      );
      expect(ack).toBeDefined();
    });
    const ack = socket.parsed.find(
      (m) => m.method === "update.report" && (m.params as { replyTo?: string }).replyTo === "req-err",
    )!;
    // Answer with a JSON-RPC error.
    socket.receive({ jsonrpc: "2.0", id: ack.id!, error: { code: -32000, message: "host refused" } });
    await vi.waitFor(() => {
      expect(updates.current().status).toBe("ready");
    });
    expect(installed).toEqual([]);
    stop();
  });

  it("aborts the install when the host never answers the report (timeout)", async () => {
    vi.useFakeTimers();
    try {
      const installed: string[] = [];
      const { sockets, openSocket } = harness();
      const updates = makeShellUpdater({
        install: async () => {
          installed.push("yes");
        },
      });
      const stop = followHost(connection, () => undefined, undefined, openSocket, updates);
      const socket = sockets[0]!;
      socket.open();
      await updates.check();
      updates.onHostState({ working: [], closeToTray: true, autoResumeOnStartup: false });
      socket.receive({ jsonrpc: "2.0", method: "event", params: updateCommand("install", "req-timeout") });
      // Let the report be sent, then advance past the timeout without answering.
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(2000);
      // The install was aborted.
      expect(installed).toEqual([]);
      expect(updates.current().status).toBe("ready");
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
