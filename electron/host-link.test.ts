import { describe, expect, it, vi } from "vite-plus/test";

import type { Event } from "@/protocol/Event";

import { Attention, type IdleState } from "./attention.ts";
import { followHost, HostMirror } from "./host-link.ts";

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

  methods(): string[] {
    return this.sent.map((line) => (JSON.parse(line) as { method: string }).method);
  }

  params(at: number): unknown {
    return (JSON.parse(this.sent[at]!) as { params: unknown }).params;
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
