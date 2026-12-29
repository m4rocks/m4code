import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import type { Event } from "@/protocol/Event";

import { EventBus } from "../core/events.ts";
import type { Client, MeshOutgoing } from "../server/client.ts";
import { createMeshLive, type LiveSocketLike } from "./live.ts";
import { peerKeyOf, proofForToken } from "./proxy.ts";

const TOKEN = "peer-token-for-b";
const NOW = 1_700_000_100_000;
const ALL = ["read", "write", "terminal", "orchestrate"];

class FakeSocket implements LiveSocketLike {
  sent: string[] = [];
  closed = false;
  #message: ((data: string) => void)[] = [];
  #close: (() => void)[] = [];

  send = (data: string): void => {
    this.sent.push(data);
  };
  close = (): void => {
    if (this.closed) return;
    this.closed = true;
    for (const callback of this.#close) callback();
  };
  onMessage = (callback: (data: string) => void): void => {
    this.#message.push(callback);
  };
  onClose = (callback: () => void): void => {
    this.#close.push(callback);
  };
  /** A message arriving from the other end of the socket. */
  emit = (value: unknown): void => {
    const data = typeof value === "string" ? value : JSON.stringify(value);
    for (const callback of this.#message) callback(data);
  };
  messages(): Record<string, unknown>[] {
    return this.sent.map((data) => JSON.parse(data) as Record<string, unknown>);
  }
}

interface Timer {
  fn: () => void;
  ms: number;
  cleared: boolean;
  fired: boolean;
}

function makeLive(
  over: {
    peerFor?: (hostId: string) => { address: string; token: string } | null;
    ownAccess?: () => "full" | "controlled";
    isTrustedFull?: (hostId: string) => boolean;
  } = {},
) {
  const events = new EventBus();
  const sockets: FakeSocket[] = [];
  const timers: Timer[] = [];
  const detached: string[] = [];
  const closedLsp: string[] = [];
  const clearedViewing: string[] = [];
  let nonceAt = 0;
  const live = createMeshLive({
    sourceHostId: "host-a",
    events,
    ownAccess: over.ownAccess ?? (() => "full"),
    peerFor: over.peerFor ?? (() => ({ address: "http://127.0.0.1:9999", token: TOKEN })),
    peerSender: (caller) => (caller.device === "peer-device" ? "host-b" : null),
    isTrustedFull: over.isTrustedFull ?? (() => true),
    now: () => NOW,
    randomNonce: () => `nonce-${nonceAt++}`,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimer: (fn, ms) => {
      const timer: Timer = { fn, ms, cleared: false, fired: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as Timer).cleared = true;
    },
    detachConnection: (connection) =>
      Effect.sync(() => {
        detached.push(connection);
      }),
    closeConnection: (connection) =>
      Effect.sync(() => {
        closedLsp.push(connection);
      }),
    clearViewing: (connection) => clearedViewing.push(connection),
  });
  const fire = (ms: number): boolean => {
    const timer = timers.find((held) => !held.cleared && !held.fired && held.ms === ms);
    if (timer === undefined) return false;
    timer.fired = true;
    timer.fn();
    return true;
  };
  return { live, events, sockets, timers, detached, closedLsp, clearedViewing, fire };
}

function clientOf(connection: string, scopes: readonly string[] = ALL): { client: Client; sent: MeshOutgoing[] } {
  const sent: MeshOutgoing[] = [];
  const client: Client = {
    connection,
    identity: { device: `dev-${connection}`, scopes },
    subscriptions: new Set(),
    appends: false,
    lazyImages: false,
    isGone: () => false,
    sendMesh: (message) => sent.push(message),
  };
  return { client, sent };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Subscribe and have the fake B acknowledge the last subscribe message it was sent. */
async function subscribed(
  made: ReturnType<typeof makeLive>,
  client: Client,
  params: Record<string, unknown> = {},
): Promise<{ liveId: string; bootId: string; seq: number; subscriptionId: string }> {
  const pending = Effect.runPromise(
    made.live.subscribe(client, { targetHostId: "host-b", subscriptionId: "s1", threadIds: ["t1"], ...params }),
  );
  await tick();
  const socket = made.sockets.at(-1)!;
  const asks = socket.messages().filter((message) => message["type"] === "subscribe");
  const liveId = asks.at(-1)!["liveId"] as string;
  socket.emit({ type: "subscribed", liveId, bootId: "boot-b", seq: 42 });
  return pending;
}

test("subscriptions to one peer share a socket, ref-counted, closing after 60 s idle", async () => {
  const made = makeLive();
  const one = clientOf("conn-1");
  const two = clientOf("conn-2");
  const first = await subscribed(made, one.client);
  expect(first).toMatchObject({ subscriptionId: "s1", bootId: "boot-b", seq: 42 });
  expect(first.liveId).toBeTruthy();
  const second = await subscribed(made, two.client);
  expect(made.sockets).toHaveLength(1);
  expect(second.liveId).not.toBe(first.liveId);
  expect(made.live.subscriptionCount()).toBe(2);
  expect(made.live.openTargets()).toEqual(["host-b"]);
  expect(made.live.liveIdFor(one.client, "host-b")).toBe(first.liveId);
  expect(made.live.liveIdFor(one.client, "host-b", second.liveId)).toBeNull();

  await Effect.runPromise(made.live.unsubscribe(one.client, { subscriptionId: "s1" }));
  expect(made.live.subscriptionCount()).toBe(1);
  expect(made.sockets[0]!.closed).toBe(false);
  expect(made.sockets[0]!.messages()).toContainEqual({ type: "unsubscribe", liveId: first.liveId });

  await Effect.runPromise(made.live.unsubscribe(two.client, { subscriptionId: "s1" }));
  expect(made.live.subscriptionCount()).toBe(0);
  // Nothing closes at once: the idle timer holds the socket for a late subscriber.
  expect(made.sockets[0]!.closed).toBe(false);
  expect(made.timers.some((timer) => !timer.cleared && timer.ms === 60_000)).toBe(true);
  expect(made.fire(60_000)).toBe(true);
  expect(made.sockets[0]!.closed).toBe(true);
  expect(made.live.openTargets()).toEqual([]);
});

test("a dropped peer socket resyncs its subscribers and resubscribes on reconnect", async () => {
  const made = makeLive();
  const one = clientOf("conn-1");
  const sub = await subscribed(made, one.client);
  const dropped = made.sockets[0]!;

  dropped.close();
  expect(one.sent).toEqual([
    { method: "mesh.resync", params: { hostId: "host-b", subscriptionId: "s1" } },
  ]);
  expect(made.fire(1_000)).toBe(true);
  expect(made.sockets).toHaveLength(2);
  const remade = made.sockets[1]!;
  const asks = remade.messages().filter((message) => message["type"] === "subscribe");
  expect(asks).toHaveLength(1);
  expect(asks[0]).toMatchObject({ liveId: sub.liveId });
  remade.emit({ type: "subscribed", liveId: sub.liveId, bootId: "boot-b2", seq: 50 });

  const event = { type: "entry", threadId: "t1", index: 0, entry: { User: "hi" } };
  remade.emit({ type: "event", liveId: sub.liveId, event });
  expect(one.sent.at(-1)).toEqual({
    method: "mesh.event",
    params: { hostId: "host-b", subscriptionId: "s1", event },
  });
  // An event for a subscription this host no longer holds goes nowhere.
  remade.emit({ type: "event", liveId: "nobody", event });
  expect(one.sent).toHaveLength(2);
});

test("a client socket going away drops only its own subscriptions", async () => {
  const made = makeLive();
  const one = clientOf("conn-1");
  const two = clientOf("conn-2");
  const first = await subscribed(made, one.client);
  await subscribed(made, two.client);

  await Effect.runPromise(made.live.disconnect("conn-1"));
  expect(made.live.subscriptionCount()).toBe(1);
  expect(made.sockets[0]!.messages()).toContainEqual({ type: "unsubscribe", liveId: first.liveId });
  expect(made.live.liveIdFor(two.client, "host-b")).toBeTruthy();

  await Effect.runPromise(made.live.disconnect("conn-2"));
  expect(made.live.subscriptionCount()).toBe(0);
  expect(made.timers.some((timer) => !timer.cleared && timer.ms === 60_000)).toBe(true);
});

test("subscribing to an untrusted or Controlled peer, or B's refusal, fails cleanly", async () => {
  const one = clientOf("conn-1");
  const untrusted = makeLive({ peerFor: () => null });
  const refused = await Effect.runPromise(
    Effect.result(untrusted.live.subscribe(one.client, { targetHostId: "host-c", subscriptionId: "s1" })),
  );
  expect(refused).toMatchObject({ _tag: "Failure", failure: { code: "forbidden" } });
  expect(untrusted.sockets).toEqual([]);

  const controlled = makeLive({ ownAccess: () => "controlled" });
  const refusedSelf = await Effect.runPromise(
    Effect.result(controlled.live.subscribe(one.client, { targetHostId: "host-b", subscriptionId: "s1" })),
  );
  expect(refusedSelf).toMatchObject({ _tag: "Failure", failure: { code: "forbidden" } });

  const made = makeLive();
  const pending = Effect.runPromise(
    Effect.result(made.live.subscribe(one.client, { targetHostId: "host-b", subscriptionId: "s1", threadIds: [] })),
  );
  await tick();
  const socket = made.sockets.at(-1)!;
  const liveId = socket.messages().at(-1)!["liveId"] as string;
  socket.emit({ type: "error", liveId, message: "That device may not mesh.subscribe (needs the read scope)." });
  expect(await pending).toMatchObject({ _tag: "Failure", failure: { code: "failed" } });
  expect(made.live.subscriptionCount()).toBe(0);
});

// ---- B side --------------------------------------------------------------------------------------------------------

const bSubscribe = (liveId: string, over: Partial<Parameters<typeof proofForToken>[1]> = {}) =>
  JSON.stringify({
    type: "subscribe",
    liveId,
    threadIds: ["t1"],
    proof: proofForToken(TOKEN, {
      sourceHostId: "host-b",
      clientDeviceId: "dev-conn-1",
      clientId: "",
      method: "mesh.subscribe",
      scopes: ["read", "write"],
      exp: NOW + 60_000,
      nonce: `b-${liveId}`,
      ...over,
    }),
  });

test("B holds a virtual client per liveId and filters its events like a socket", async () => {
  const made = makeLive();
  const socket = new FakeSocket();
  made.live.handleSocket(socket, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN));
  socket.emit(bSubscribe("live-1"));
  expect(socket.messages()).toEqual([{ type: "subscribed", liveId: "live-1", bootId: made.events.bootId, seq: 0 }]);
  expect(made.live.virtualCount()).toBe(1);

  const entry = { type: "entry", threadId: "t1", index: 0, entry: { User: "hi" } } as unknown as Event;
  made.events.publishThread(entry, "t1");
  made.events.publishThread({ ...entry, threadId: "t2" } as Event, "t2");
  made.events.publish({ type: "projects", seq: 1, projects: [] });
  made.events.publishTo({ type: "terminal", id: "term-1", data: "out" }, "mesh-live:live-1");
  made.events.publishTo({ type: "terminal", id: "term-1", data: "not for you" }, "someone-else");
  const got = socket.messages().slice(1);
  expect(got).toEqual([
    { type: "event", liveId: "live-1", event: { type: "entry", threadId: "t1", index: 0, entry: { User: "hi" } } },
    { type: "event", liveId: "live-1", event: { type: "terminal", id: "term-1", data: "out" } },
  ]);

  const client = made.live.liveClientFor("live-1", "host-b", ["read", "terminal"]);
  expect(client?.connection).toBe("mesh-live:live-1");
  expect(client?.proxyOrigin).toBe("proxy:host-b:dev-conn-1");
  expect(client?.subscriptions).toEqual(new Set(["t1"]));
  expect(made.live.liveClientFor("live-1", "host-z", ["read"])).toBeNull();

  socket.emit(JSON.stringify({ type: "unsubscribe", liveId: "live-1" }));
  expect(made.live.virtualCount()).toBe(0);
  expect(made.detached).toEqual(["mesh-live:live-1"]);
  expect(made.closedLsp).toEqual(["mesh-live:live-1"]);
  expect(made.clearedViewing).toEqual(["mesh-live:live-1"]);
  made.events.publishThread(entry, "t1");
  expect(socket.messages()).toHaveLength(3);
});

test("B sends workspace summaries only to virtual clients that asked for the workspace", async () => {
  const made = makeLive();
  const socket = new FakeSocket();
  made.live.handleSocket(socket, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN));
  socket.emit(JSON.stringify({ type: "subscribe", liveId: "ws-1", threadIds: [], workspace: true, proof: JSON.parse(bSubscribe("ws-1"))["proof"] }));
  expect(made.live.virtualCount()).toBe(1);
  made.events.publish({ type: "projects", seq: 3, projects: [] });
  expect(socket.messages().at(-1)).toEqual({
    type: "event",
    liveId: "ws-1",
    event: { type: "projects", seq: 3, projects: [] },
  });
});

test("B refuses a forged or scopeless live proof, and drops its virtual clients with the socket", async () => {
  const made = makeLive();
  const socket = new FakeSocket();
  made.live.handleSocket(socket, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN));
  socket.emit(JSON.stringify({ ...JSON.parse(bSubscribe("bad-1")), proof: { ...JSON.parse(bSubscribe("bad-1"))["proof"], mac: "0".repeat(64) } }));
  expect(socket.messages().at(-1)).toMatchObject({ type: "error", liveId: "bad-1" });
  expect(made.live.virtualCount()).toBe(0);

  socket.emit(bSubscribe("live-9"));
  expect(made.live.virtualCount()).toBe(1);
  socket.close();
  expect(made.live.virtualCount()).toBe(0);
  expect(made.detached).toEqual(["mesh-live:live-9"]);
});
