import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { Connection, RpcError, type SocketLike } from "./rpc";

class FakeSocket implements SocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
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

  frames(): { id: number; method: string; params: Record<string, unknown> }[] {
    return this.sent.map((raw) => JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> });
  }
}

function connect() {
  const sockets: FakeSocket[] = [];
  const connection = new Connection({
    url: "ws://127.0.0.1:8734/ws",
    token: "abc",
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
  });
  connection.connect();
  return { connection, sockets };
}

describe("Connection", () => {
  it("passes the protocol version and token on the upgrade url", () => {
    const { connection, sockets } = connect();
    expect(sockets[0]?.url).toBe("ws://127.0.0.1:8734/ws?protocol=2&token=abc");
    connection.close();
  });

  it("matches each response to its request, out of order", async () => {
    const { connection, sockets } = connect();
    const socket = sockets[0];
    socket.open();

    const first = connection.request<{ n: number }>("threads.get", { id: "a" });
    const second = connection.request<{ n: number }>("usage.windows");
    const [getFrame, windowsFrame] = socket.frames();

    socket.receive({ jsonrpc: "2.0", id: windowsFrame.id, result: { n: 2 } });
    socket.receive({ jsonrpc: "2.0", id: getFrame.id, result: { n: 1 } });

    await expect(first).resolves.toEqual({ n: 1 });
    await expect(second).resolves.toEqual({ n: 2 });
    expect(getFrame.method).toBe("threads.get");
    expect(windowsFrame.method).toBe("usage.windows");
    connection.close();
  });

  it("maps a JSON-RPC error to an RpcError with the host's code", async () => {
    const { connection, sockets } = connect();
    const socket = sockets[0];
    socket.open();

    const request = connection.request("threads.get", { id: "nope" });
    const [frame] = socket.frames();
    socket.receive({
      jsonrpc: "2.0",
      id: frame.id,
      error: { code: -32602, message: "no such thread", data: { code: "not_found" } },
    });

    await expect(request).rejects.toBeInstanceOf(RpcError);
    await expect(request).rejects.toMatchObject({ code: "not_found", message: "no such thread" });
    connection.close();
  });

  it("adds a commandId to mutations only", async () => {
    const { connection, sockets } = connect();
    const socket = sockets[0];
    socket.open();

    void connection.request("message.send", { threadId: "t1", text: "hi", attachments: [], steer: false });
    void connection.request("files.read", { path: "/tmp/x" });

    const [send, read] = socket.frames();
    expect(typeof send.params.commandId).toBe("string");
    expect(send.params.commandId).toMatch(/^[0-9a-f-]{36}$/);
    expect(read.params.commandId).toBeUndefined();

    void connection.request("message.send", { threadId: "t1", commandId: "given" });
    const retried = socket.frames()[2];
    expect(retried?.params.commandId).toBe("given");
    connection.close();
  });

  it("fails what is still waiting when it is closed for good", async () => {
    const { connection, sockets } = connect();
    sockets[0].open();
    const sent = connection.request("files.read", { path: "/tmp/x" });
    connection.close();
    await expect(sent).rejects.toThrow("Device disconnected.");
    await expect(connection.request("files.read", { path: "/tmp/x" })).rejects.toThrow("Device disconnected.");
  });

  it("sends language server traffic without a commandId", () => {
    const { connection, sockets } = connect();
    sockets[0].open();
    void connection.request("lsp.send", { id: "l1", messages: [] }).catch(() => undefined);
    expect(sockets[0].frames()[0].params.commandId).toBeUndefined();
    connection.close();
  });

  it("keeps terminal traffic free of commandIds", async () => {
    const { connection, sockets } = connect();
    const socket = sockets[0];
    socket.open();

    void connection.request("terminal.open", { cwd: "/work", cols: 80, rows: 24 }).catch(() => undefined);
    void connection.request("terminal.input", { id: "tty", data: "h" }).catch(() => undefined);
    void connection.request("terminal.resize", { id: "tty", cols: 100, rows: 30 }).catch(() => undefined);

    const [open, input, resize] = socket.frames();
    expect(typeof open?.params.commandId).toBe("string");
    expect(input?.params.commandId).toBeUndefined();
    expect(resize?.params.commandId).toBeUndefined();
    connection.close();
  });

  it("re-runs a socket-bound sign-in fresh after a drop, but keeps a terminal open's receipt", async () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    const opened = connection.request<{ id: string }>("terminal.open", { cwd: "/work", cols: 80, rows: 24 });
    void connection.request("harness.signIn", { harness: "claude" });
    void connection.request("threads.rename", { id: "a", title: "one" });
    const [openFrame, , renameFrame] = sockets[0].frames();
    expect(typeof openFrame?.params.commandId).toBe("string");

    sockets[0].close();
    vi.advanceTimersByTime(1_000);
    const reopened = sockets[1];
    reopened.open();

    const [resentOpen, resentSignIn, resentRename] = reopened.frames();
    // A detachable PTY survives its socket, so the open's receipt still hands back a live terminal: it keeps
    // its commandId and the host replays the first result instead of spawning a second shell.
    expect(resentOpen?.method).toBe("terminal.open");
    expect(resentOpen?.params.commandId).toBe(openFrame?.params.commandId);
    expect(resentOpen?.params.cwd).toBe("/work");
    // A harness sign-in dies with its socket, so it goes out without its commandId and runs fresh.
    expect(resentSignIn?.method).toBe("harness.signIn");
    expect(resentSignIn?.params.commandId).toBeUndefined();
    // Any other mutation keeps its commandId, so the host still deduplicates it.
    expect(resentRename?.method).toBe("threads.rename");
    expect(resentRename?.params.commandId).toBe(renameFrame?.params.commandId);

    // The replayed receipt resolves the original caller with the same, still-live terminal id.
    reopened.receive({ jsonrpc: "2.0", id: resentOpen?.id, result: { id: "tty-1" } });
    await expect(opened).resolves.toEqual({ id: "tty-1" });

    connection.close();
    vi.useRealTimers();
  });

  it("discards a terminal.attach on drop instead of replaying it with a stale afterSeq", async () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    const attach = connection.request("terminal.attach", { id: "tty", afterSeq: 7 });
    void connection.request("threads.rename", { id: "a", title: "one" }).catch(() => undefined);
    const [attachFrame] = sockets[0].frames();
    // No commandId: the surface's own reconnect handler drives the reattach with the afterSeq it holds then.
    expect(attachFrame?.params.commandId).toBeUndefined();

    sockets[0].close();

    await expect(attach).rejects.toThrow("Device disconnected.");

    vi.advanceTimersByTime(1_000);
    const reopened = sockets[1];
    reopened.open();
    expect(reopened.frames().map((frame) => frame.method)).toEqual(["threads.rename"]);

    connection.close();
    vi.useRealTimers();
  });

  it("closes the socket it has before connecting again", async () => {
    const { connection, sockets } = connect();
    sockets[0].open();
    const pending = connection.request<{ ok: boolean }>("threads.get", { id: "a" });

    connection.connect();
    expect(sockets).toHaveLength(2);
    expect(sockets[0].readyState).toBe(3);

    const second = sockets[1];
    second.open();
    const [resent] = second.frames();
    expect(resent?.method).toBe("threads.get");

    second.receive({ jsonrpc: "2.0", id: resent.id, result: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });
    connection.close();
  });

  it("resends what was in flight in the order it was sent", async () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    void connection.request("threads.rename", { id: "a", title: "one" });
    void connection.request("threads.rename", { id: "a", title: "two" });
    void connection.request("threads.rename", { id: "a", title: "three" });

    sockets[0].close();
    vi.advanceTimersByTime(1_000);
    const reopened = sockets[1];
    reopened.open();

    expect(reopened.frames().map((frame) => frame.params.title)).toEqual(["one", "two", "three"]);
    connection.close();
    vi.useRealTimers();
  });

  it("queues requests made before the socket opens", async () => {
    const { connection, sockets } = connect();
    const socket = sockets[0];

    const pending = connection.request<{ ok: boolean }>("threads.get", { id: "a" });
    expect(socket.sent).toHaveLength(0);

    socket.open();
    const [frame] = socket.frames();
    expect(frame?.method).toBe("threads.get");

    socket.receive({ jsonrpc: "2.0", id: frame.id, result: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });
    connection.close();
  });

  it("reports each turn of the connection and resends what was in flight", async () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    const statuses: string[] = [];
    connection.onStatus((status) => statuses.push(status));

    sockets[0].open();
    const pending = connection.request<{ ok: boolean }>("threads.get", { id: "a" });
    const original = sockets[0].frames()[0];

    sockets[0].close();
    expect(statuses).toContain("reconnecting");

    vi.advanceTimersByTime(1_000);
    const reopened = sockets[1];
    expect(reopened).toBeDefined();
    reopened.open();

    const resent = reopened.frames()[0];
    expect(resent?.id).toBe(original?.id);

    reopened.receive({ jsonrpc: "2.0", id: resent.id, result: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });

    connection.close();
    vi.useRealTimers();
  });

  it("replaces a socket that stays silent after the page resumes", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    connection.check(3_000);
    expect(sockets[0].frames().at(-1)?.method).toBe("ping");
    vi.advanceTimersByTime(2_999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    connection.close();
    vi.useRealTimers();
  });

  it("gives up sooner on the first handshake after a resume, which may be on a network that is gone", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();
    connection.check(1_200);
    vi.advanceTimersByTime(1_200);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(4_000);
    expect(sockets[1]?.readyState).toBe(3);
    connection.close();
    vi.useRealTimers();
  });

  it("keeps a socket that answers the resume ping", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    connection.check(3_000);
    const ping = JSON.parse(sockets[0].sent.at(-1) ?? "{}") as { id: unknown };
    sockets[0].receive({ jsonrpc: "2.0", id: ping.id, result: "pong" });
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
    expect(connection.getStatus()).toBe("open");

    connection.close();
    vi.useRealTimers();
  });

  it("replaces a socket that wakes up delivering old frames but never answers the resume ping", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    connection.check(3_000);
    // What the old socket took in before the phone slept is no proof that it still works.
    sockets[0].receive({ jsonrpc: "2.0", method: "event", params: { type: "state" } });
    sockets[0].receive({ jsonrpc: "2.0", id: null, result: "pong" });
    vi.advanceTimersByTime(3_000);
    expect(sockets).toHaveLength(2);

    connection.close();
    vi.useRealTimers();
  });

  it("lets a conversation finish downloading on a slow link before it calls the socket dead", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();
    void connection.request("threads.get", { id: "a" }).catch(() => undefined);
    const get = sockets[0].frames().at(-1);

    connection.check();
    vi.advanceTimersByTime(19_999);
    expect(sockets).toHaveLength(1);
    // The answer came, then the pong that waited behind it.
    sockets[0].receive({ jsonrpc: "2.0", id: get?.id, result: {} });
    const ping = sockets[0].sent.map((raw) => JSON.parse(raw) as { id?: unknown }).find((frame) => String(frame.id).startsWith("check-"));
    sockets[0].receive({ jsonrpc: "2.0", id: ping?.id, result: "pong" });
    vi.advanceTimersByTime(30_000);
    expect(sockets).toHaveLength(1);

    // Nothing is on its way now, so a dead socket is found as fast as before, whatever else was asked.
    void connection.request("host.visibility", { visible: true }).catch(() => undefined);
    connection.check();
    vi.advanceTimersByTime(3_000);
    expect(sockets).toHaveLength(2);

    connection.close();
    vi.useRealTimers();
  });

  it("still replaces a socket that never delivers the conversation", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();
    void connection.request("threads.get", { id: "a" }).catch(() => undefined);
    connection.check();
    vi.advanceTimersByTime(20_000);
    expect(sockets).toHaveLength(2);
    connection.close();
    vi.useRealTimers();
  });

  it("waits longer than the silence limit for a conversation, but not for ever", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();
    void connection.request("threads.get", { id: "a" }).catch(() => undefined);
    vi.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(90_000);
    expect(sockets.length).toBeGreaterThan(1);
    connection.close();
    vi.useRealTimers();
  });

  it("retries at once on resume instead of waiting out the backoff", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();
    sockets[0].close();
    expect(sockets).toHaveLength(1);

    connection.check();
    expect(sockets).toHaveLength(2);

    connection.close();
    vi.useRealTimers();
  });

  it("delivers host events to listeners", () => {
    const { connection, sockets } = connect();
    const socket = sockets[0];
    socket.open();

    const seen: unknown[] = [];
    connection.onEvent((method, params) => seen.push({ method, params }));
    socket.receive({ jsonrpc: "2.0", method: "event", params: { type: "threadRemoved", seq: 1, id: "t1" } });

    expect(seen).toEqual([{ method: "event", params: { type: "threadRemoved", seq: 1, id: "t1" } }]);
    connection.close();
  });

  it("moves to reconnecting and offline instead of staying stuck in connecting when WebSocket construction throws", () => {
    vi.useFakeTimers();
    const statuses: string[] = [];
    const connection = new Connection({
      url: "ws://100.64.0.5:8734/ws",
      createSocket: () => {
        throw new Error("CSP blocked");
      },
    });
    connection.onStatus((s) => statuses.push(s));
    connection.connect();

    expect(connection.getStatus()).toBe("reconnecting");
    // Attempts that fail at once, as they do while a phone's network wakes up, are not yet a host that is off.
    vi.advanceTimersByTime(2_000);
    expect(connection.getStatus()).toBe("reconnecting");
    vi.advanceTimersByTime(10_000);
    expect(connection.getStatus()).toBe("offline");
    expect(statuses).toContain("reconnecting");
    expect(statuses).toContain("offline");

    connection.close();
    vi.useRealTimers();
  });

  it("stays offline or reconnecting while it retries a host that was given up on", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    for (let drop = 0; drop < 3; drop++) {
      sockets.at(-1)!.close();
      vi.advanceTimersByTime(drop === 2 ? 0 : 4_000);
    }
    expect(connection.getStatus()).toBe("offline");
    const statuses: string[] = [];
    connection.onStatus((s) => statuses.push(s));
    // What a woken or refocused window does.
    connection.check();
    expect(statuses).toEqual(["reconnecting"]);
    connection.close();
    vi.useRealTimers();
  });

  it("drops a socket that hangs in CONNECTING past the connect timeout", () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
      url: "wss://slow.tailnet.ts.net:8734/ws",
      connectTimeout: 5_000,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    connection.connect();
    expect(connection.getStatus()).toBe("connecting");

    vi.advanceTimersByTime(5_000);
    expect(connection.getStatus()).toBe("reconnecting");
    expect(sockets[0]?.readyState).toBe(3);

    connection.close();
    vi.useRealTimers();
  });

  it("replaces a stale CONNECTING socket immediately on wake instead of waiting for connectTimeout", () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
      url: "wss://slow.tailnet.ts.net:8734/ws",
      connectTimeout: 8_000,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    connection.connect();
    expect(sockets).toHaveLength(1);

    // The events of one wake-up (visible, focused, online) come seconds apart and leave a young handshake alone.
    vi.advanceTimersByTime(1_500);
    connection.check();
    expect(sockets).toHaveLength(1);
    connection.close();

    // One that has been at it since before the page slept is replaced right away.
    connection.connect();
    expect(sockets).toHaveLength(2);
    vi.setSystemTime(Date.now() + 60_000);
    connection.check();
    expect(sockets).toHaveLength(3);
    expect(sockets[1]?.readyState).toBe(3);

    connection.close();
    vi.useRealTimers();
  });

  it("gives a handshake its full time after WebKit held it back for the one before", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    // Never answered, so it is given up on after 8 s, and Safari starts the next one 5.3 s after that.
    vi.advanceTimersByTime(8_000);
    expect(sockets[0]?.readyState).toBe(3);
    vi.advanceTimersByTime(200);
    expect(sockets).toHaveLength(2);

    // Focusing the page counts from when the handshake could begin, not from when it was asked for.
    vi.advanceTimersByTime(6_000);
    connection.check(1_200);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(2_500);
    expect(sockets[1]?.readyState).toBe(0);
    sockets[1]?.open();
    expect(connection.getStatus()).toBe("open");

    connection.close();
    vi.useRealTimers();
  });

  it("caps a fresh CONNECTING socket's remaining handshake timeout on wake without killing it immediately", () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const connection = new Connection({
      url: "wss://slow.tailnet.ts.net:8734/ws",
      connectTimeout: 8_000,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    connection.connect();
    vi.advanceTimersByTime(200);
    connection.check();
    // Still trying the fresh handshake right after wake.
    expect(sockets).toHaveLength(1);
    // But capped at 4 s from open (3.8 s remaining), not 8 s.
    vi.advanceTimersByTime(3_799);
    expect(sockets[0]?.readyState).toBe(0);
    vi.advanceTimersByTime(1);
    expect(sockets[0]?.readyState).toBe(3);
    expect(connection.getStatus()).toBe("reconnecting");

    connection.close();
    vi.useRealTimers();
  });

  it("does not extend an active resume check when visibility/focus/online fire back-to-back, and runs onAlive only on pong", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    const alive = vi.fn();
    connection.check(1_200, alive);
    expect(sockets[0].frames()).toHaveLength(1);
    vi.advanceTimersByTime(600);
    // Second check halfway through must NOT send a second ping or push the deadline out to t=1800.
    connection.check(1_200, alive);
    expect(sockets[0].frames()).toHaveLength(1);
    vi.advanceTimersByTime(599);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    expect(alive).not.toHaveBeenCalled();

    // When the replacement socket answers the resume ping, onAlive fires once per callback.
    sockets[1].open();
    connection.check(1_200, alive);
    const ping = JSON.parse(sockets[1].sent.at(-1) ?? "{}") as { id: unknown };
    sockets[1].receive({ jsonrpc: "2.0", id: ping.id, result: "pong" });
    expect(alive).toHaveBeenCalledTimes(1);

    connection.close();
    vi.useRealTimers();
  });

  it("drops a silently dead socket after the tightened silence limit", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    vi.advanceTimersByTime(20_000);
    expect(sockets).toHaveLength(1);
    // By the 30 s tick (past 22 s silence limit), the silent socket is dropped and retried.
    vi.advanceTimersByTime(11_000);
    expect(sockets.length).toBeGreaterThan(1);

    connection.close();
    vi.useRealTimers();
  });

  it("rejects durable requests on drop instead of requeuing them", async () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    const durable = connection.request("message.send", { threadId: "t1", text: "hi" }, { durable: true });
    void connection.request("threads.rename", { id: "a", title: "one" }).catch(() => undefined);

    sockets[0].close();

    // The durable outbox owns the retry and commandId; the connection lets go of the promise.
    await expect(durable).rejects.toThrow("Device disconnected.");

    // A non-durable mutation is still requeued and resent on the next socket.
    vi.advanceTimersByTime(1_000);
    const reopened = sockets[1];
    reopened.open();
    const [resent] = reopened.frames();
    expect(resent?.method).toBe("threads.rename");

    connection.close();
    vi.useRealTimers();
  });

  it("discards unrepeatable requests on drop instead of replaying stale input", async () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    const input = connection.request("terminal.input", { id: "tty", data: "h" });
    const lsp = connection.request("lsp.send", { id: "l1", messages: [] });
    const invite = connection.request("peers.invite", { url: "wss://peer.example/ws" });
    void connection.request("threads.rename", { id: "a", title: "one" }).catch(() => undefined);

    sockets[0].close();

    await expect(input).rejects.toThrow("Device disconnected.");
    await expect(lsp).rejects.toThrow("Device disconnected.");
    await expect(invite).rejects.toThrow("Device disconnected.");

    // Only the repeatable mutation is resent.
    vi.advanceTimersByTime(1_000);
    const reopened = sockets[1];
    reopened.open();
    expect(reopened.frames().map((frame) => frame.method)).toEqual(["threads.rename"]);

    connection.close();
    vi.useRealTimers();
  });

  it("keeps only the latest terminal.resize per terminal on drop", async () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    const stale = connection.request("terminal.resize", { id: "tty1", cols: 80, rows: 24 });
    void connection.request("terminal.resize", { id: "tty2", cols: 100, rows: 30 }).catch(() => undefined);
    void connection.request("terminal.resize", { id: "tty1", cols: 120, rows: 40 }).catch(() => undefined);

    sockets[0].close();

    // The older resize for tty1 is superseded by the newer one for the same terminal.
    await expect(stale).rejects.toThrow("Device disconnected.");

    vi.advanceTimersByTime(1_000);
    const reopened = sockets[1];
    reopened.open();
    // Only the latest resize per terminal survives, in send order.
    expect(reopened.frames().map((frame) => frame.params)).toEqual([
      { id: "tty2", cols: 100, rows: 30 },
      { id: "tty1", cols: 120, rows: 40 },
    ]);

    connection.close();
    vi.useRealTimers();
  });

  it("steps the backoff up to a 30 s ceiling after the fast retries", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5); // deterministic jitter of 1.0
    let created = 0;
    const connection = new Connection({
      url: "ws://127.0.0.1:8734/ws",
      createSocket: () => {
        created += 1;
        throw new Error("no host");
      },
    });
    connection.connect();
    expect(created).toBe(1);

    // Fast retries through attempt 5: 150, 300, 600, 1200, 2400 ms.
    vi.advanceTimersByTime(150);
    expect(created).toBe(2);
    vi.advanceTimersByTime(300);
    expect(created).toBe(3);
    vi.advanceTimersByTime(600);
    expect(created).toBe(4);
    vi.advanceTimersByTime(1_200);
    expect(created).toBe(5);
    vi.advanceTimersByTime(2_400);
    expect(created).toBe(6);

    // Attempt 6 steps up past the old 4 s cap: 4800 ms.
    vi.advanceTimersByTime(4_799);
    expect(created).toBe(6);
    vi.advanceTimersByTime(1);
    expect(created).toBe(7);

    // Attempt 7: 9600 ms. Attempt 8: 19200 ms. Attempt 9+: the 30 s ceiling.
    vi.advanceTimersByTime(9_600);
    expect(created).toBe(8);
    vi.advanceTimersByTime(19_200);
    expect(created).toBe(9);
    vi.advanceTimersByTime(29_999);
    expect(created).toBe(9);
    vi.advanceTimersByTime(1);
    expect(created).toBe(10);
    vi.advanceTimersByTime(30_000);
    expect(created).toBe(11);

    connection.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps the backoff clock across a resume so repeated wake storms still reach offline", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { connection, sockets } = connect();
    sockets[0].open();

    // Three drops over more than 6 s: the status reads offline.
    sockets[0].close();
    vi.advanceTimersByTime(4_000);
    sockets[1].close();
    vi.advanceTimersByTime(4_000);
    sockets[2].close();
    expect(connection.getStatus()).toBe("offline");

    // A wake fires check(): the socket is replaced but the attempt count and lostAt are kept.
    connection.check();
    expect(connection.getStatus()).toBe("reconnecting");

    // The replacement socket fails too. Because the clock was not reset, this reads offline at once.
    sockets.at(-1)!.close();
    expect(connection.getStatus()).toBe("offline");

    connection.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("resets the backoff clock on an explicit connect()", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { connection, sockets } = connect();
    sockets[0].open();

    sockets[0].close();
    vi.advanceTimersByTime(4_000);
    sockets[1].close();
    vi.advanceTimersByTime(4_000);
    sockets[2].close();
    expect(connection.getStatus()).toBe("offline");

    // An explicit connect() starts fresh: the next failure is a fast retry, not offline.
    connection.connect();
    expect(connection.getStatus()).toBe("reconnecting");
    sockets.at(-1)!.close();
    expect(connection.getStatus()).toBe("reconnecting");

    connection.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("scales the resume deadline to the measured hello RTT", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    // With no hello measured, the default resume deadline is 1.2 s.
    connection.check();
    vi.advanceTimersByTime(1_199);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    // A slow link (hello RTT 3 s) gets a proportionally longer deadline: 2 * 3000 = 6 s.
    sockets[1].open();
    connection.noteHelloMs(3_000);
    connection.check();
    vi.advanceTimersByTime(5_999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);

    // A fast link (hello RTT 100 ms) stays at the 1.2 s floor.
    sockets[2].open();
    connection.noteHelloMs(100);
    connection.check();
    vi.advanceTimersByTime(1_199);
    expect(sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(4);

    // The deadline is capped at 10 s even for a very slow link.
    sockets[3].open();
    connection.noteHelloMs(30_000);
    connection.check();
    vi.advanceTimersByTime(9_999);
    expect(sockets).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(5);

    connection.close();
    vi.useRealTimers();
  });

  it("ignores a non-positive hello RTT", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    connection.noteHelloMs(0);
    connection.noteHelloMs(-500);
    connection.check();
    vi.advanceTimersByTime(1_199);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    connection.close();
    vi.useRealTimers();
  });

  it("gives relay block downloads the loading deadline on wake", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    sockets[0].open();

    // A replicas.* request is in flight: the wake check waits for the download, not 1.2 s.
    void connection.request("replicas.pull", { since: 0 }).catch(() => undefined);
    connection.check();
    vi.advanceTimersByTime(19_999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    connection.close();
    vi.useRealTimers();
  });

  it("goOffline detaches without closing, marks offline, and retries with backoff", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { connection, sockets } = connect();
    sockets[0].open();

    const pending = connection.request<{ ok: boolean }>("threads.rename", { id: "a", title: "one" });
    const durable = connection.request("message.send", { threadId: "t1", text: "hi" }, { durable: true });

    connection.goOffline();

    // Status is offline, and the socket was detached without being closed.
    expect(connection.getStatus()).toBe("offline");
    expect(sockets[0].readyState).toBe(1);
    expect(sockets[0].onclose).toBeNull();

    // The durable request is rejected; the normal one is requeued.
    await expect(durable).rejects.toThrow("Device disconnected.");

    // A retry is scheduled with backoff (attempt 0: 150 ms).
    vi.advanceTimersByTime(149);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    sockets[1].open();

    // The requeued request is sent on the new socket and resolves normally.
    const [resent] = sockets[1].frames();
    expect(resent?.method).toBe("threads.rename");
    sockets[1].receive({ jsonrpc: "2.0", id: resent?.id, result: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });

    connection.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("goOffline works on a socket that is still connecting", () => {
    vi.useFakeTimers();
    const { connection, sockets } = connect();
    // The socket is still CONNECTING; goOffline detaches it without closing.

    connection.goOffline();
    expect(connection.getStatus()).toBe("offline");
    expect(sockets[0].readyState).toBe(0);
    expect(sockets[0].onclose).toBeNull();

    connection.close();
    vi.useRealTimers();
  });
});

const EARLY_URL = "ws://127.0.0.1:8734/ws?protocol=2&token=abc";

function installEarly(readyState: number) {
  const early = new FakeSocket(EARLY_URL);
  early.readyState = readyState;
  const earlyMap = new Map<string, SocketLike>([[EARLY_URL, early]]);
  (window as unknown as { __m4early?: Map<string, SocketLike> }).__m4early = earlyMap;
  const created: FakeSocket[] = [];
  class CreatedSocket extends FakeSocket {
    constructor(url: string) {
      super(url);
      created.push(this);
    }
  }
  vi.stubGlobal("WebSocket", CreatedSocket);
  return { early, earlyMap, created };
}

describe("Connection adopting an early socket", () => {
  afterEach(() => {
    delete (window as unknown as { __m4early?: unknown }).__m4early;
    vi.unstubAllGlobals();
  });

  it("adopts and removes an already-open socket, running onopen once", async () => {
    const { early, earlyMap, created } = installEarly(1);
    const connection = new Connection({ url: "ws://127.0.0.1:8734/ws", token: "abc" });
    const statuses: string[] = [];
    connection.onStatus((status) => statuses.push(status));
    connection.connect();

    expect(created).toHaveLength(0);
    expect(earlyMap.has(EARLY_URL)).toBe(false);
    expect(connection.getStatus()).toBe("open");
    expect(statuses).toEqual(["open"]);
    early.onopen?.({});
    expect(statuses).toEqual(["open"]);

    const answer = connection.request<{ ok: boolean }>("threads.get", { id: "a" });
    const frame = early.frames()[0];
    expect(frame?.method).toBe("threads.get");
    early.receive({ jsonrpc: "2.0", id: frame?.id, result: { ok: true } });
    await expect(answer).resolves.toEqual({ ok: true });
    connection.close();
  });

  it("adopts and removes a still-connecting socket", async () => {
    const { early, earlyMap, created } = installEarly(0);
    const connection = new Connection({ url: "ws://127.0.0.1:8734/ws", token: "abc" });
    connection.connect();

    expect(created).toHaveLength(0);
    expect(earlyMap.has(EARLY_URL)).toBe(false);
    expect(connection.getStatus()).toBe("connecting");
    const answer = connection.request<{ ok: boolean }>("threads.get", { id: "a" });
    expect(early.sent).toHaveLength(0);

    early.open();
    expect(connection.getStatus()).toBe("open");
    const frame = early.frames()[0];
    expect(frame?.method).toBe("threads.get");
    early.receive({ jsonrpc: "2.0", id: frame?.id, result: { ok: true } });
    await expect(answer).resolves.toEqual({ ok: true });
    connection.close();
  });

  it("discards a closed socket and opens a new one", () => {
    const { early, earlyMap, created } = installEarly(3);
    const connection = new Connection({ url: "ws://127.0.0.1:8734/ws", token: "abc" });
    connection.connect();

    expect(earlyMap.has(EARLY_URL)).toBe(false);
    expect(created).toHaveLength(1);
    expect(created[0]?.url).toBe(EARLY_URL);
    expect(connection.getStatus()).toBe("connecting");
    expect(early.onopen).toBeNull();

    created[0]?.open();
    expect(connection.getStatus()).toBe("open");
    connection.close();
  });
});

describe("the early socket script in index.html", () => {
  it("opens the same connection URL Connection asks for", () => {
    const html = readFileSync("index.html", "utf8");
    const inline = [...html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((match) => match[1] ?? "")
      .find((text) => text.includes("__m4early"));
    if (inline === undefined) throw new Error("index.html has no early socket script");

    const url = "wss://mac.tailnet.ts.net:8734/ws";
    const token = "a+b/c=";
    const opened: string[] = [];
    const sockets: { closed: boolean; close: () => void }[] = [];
    const timers: { fn: () => void; ms: number }[] = [];
    class EarlySocket {
      readonly url: string;
      readyState = 0;
      closed = false;
      constructor(url: string) {
        this.url = url;
        opened.push(url);
        sockets.push(this);
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
    }
    const fakeWindow: Record<string, unknown> = {};
    const storage = {
      getItem: (key: string) => (key === "m4code.hosts" ? JSON.stringify({ hosts: [{ id: "h", name: "mac", url, token }] }) : null),
    };
    const run = new Function("window", "localStorage", "WebSocket", "setTimeout", inline) as (
      window: Record<string, unknown>,
      localStorage: { getItem: (key: string) => string | null },
      WebSocket: new (url: string) => EarlySocket,
      setTimeout: (fn: () => void, ms: number) => number,
    ) => void;
    run(fakeWindow, storage, EarlySocket, (fn, ms) => {
      timers.push({ fn, ms });
      return 0;
    });

    const asked: string[] = [];
    const connection = new Connection({
      url,
      token,
      createSocket: (requested) => {
        asked.push(requested);
        return new FakeSocket(requested);
      },
    });
    connection.connect();
    connection.close();

    expect(asked[0]).toBe("wss://mac.tailnet.ts.net:8734/ws?protocol=2&token=a%2Bb%2Fc%3D");
    expect(opened).toEqual(asked);
    const early = fakeWindow.__m4early as Map<string, unknown>;
    expect(early.get(asked[0]!)).toBe(sockets[0]);
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(60_000);
    timers[0]?.fn();
    expect(sockets[0]?.closed).toBe(true);
    expect(early.size).toBe(0);
  });
});
