import { describe, expect, it, vi } from "vitest";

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
  it("passes the token on the upgrade url", () => {
    const { connection, sockets } = connect();
    expect(sockets[0]?.url).toBe("ws://127.0.0.1:8734/ws?token=abc");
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
});
