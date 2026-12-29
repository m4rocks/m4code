import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import type { Event } from "@/protocol/Event";

import { EventBus } from "../core/events.ts";
import type { Client, MeshOutgoing } from "../server/client.ts";
import { createMeshLive, type LiveSocketLike } from "./live.ts";
import { NonceGuard, peerKeyOf, proofForToken, verifyScopeProof } from "./proxy.ts";

const TOKEN = "peer-token-for-b";
const NOW = 1_700_000_100_000;
const ALL = ["read", "write", "terminal", "orchestrate"];

class FakeSocket implements LiveSocketLike {
  sent: string[] = [];
  closed = false;
  terminated = false;
  pings = 0;
  #message: ((data: string) => void)[] = [];
  #close: (() => void)[] = [];
  #pong: (() => void)[] = [];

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
  ping = (): void => {
    this.pings += 1;
  };
  onPong = (callback: () => void): void => {
    this.#pong.push(callback);
  };
  terminate = (): void => {
    this.terminated = true;
    this.close();
  };
  emitPong = (): void => {
    for (const callback of this.#pong) callback();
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
    peerSender?: (caller: { device: string | null; scopes: readonly string[] }) => string | null;
    revalidateMs?: number;
    pingIntervalMs?: number;
    maxMissedPings?: number;
  } = {},
) {
  const events = new EventBus();
  const sockets: FakeSocket[] = [];
  const factoryCalls: { url: string; token: string }[] = [];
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
    peerSender:
      over.peerSender ??
      ((caller) => (caller.device === "peer-device" ? "host-b" : caller.device === "peer-device-2" ? "host-c" : null)),
    isTrustedFull: over.isTrustedFull ?? (() => true),
    ...(over.revalidateMs === undefined ? {} : { revalidateMs: over.revalidateMs }),
    ...(over.pingIntervalMs === undefined ? {} : { pingIntervalMs: over.pingIntervalMs }),
    ...(over.maxMissedPings === undefined ? {} : { maxMissedPings: over.maxMissedPings }),
    now: () => NOW,
    randomNonce: () => `nonce-${nonceAt++}`,
    socketFactory: (url, token) => {
      factoryCalls.push({ url, token });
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
  return { live, events, sockets, factoryCalls, timers, detached, closedLsp, clearedViewing, fire };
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

const subscribeFrom = (liveId: string, sourceHostId: string, nonce: string): string =>
  JSON.stringify({
    type: "subscribe",
    liveId,
    threadIds: ["t1"],
    proof: proofForToken(TOKEN, {
      sourceHostId,
      clientDeviceId: "dev-conn-1",
      clientId: "",
      method: "mesh.subscribe",
      scopes: ["read", "write"],
      exp: NOW + 60_000,
      nonce,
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

test("B revalidation defaults to 30 s, and ends an open socket when pairing, trust, sender or own access goes away", async () => {
  const defaults = makeLive();
  const defaultSocket = new FakeSocket();
  defaults.live.handleSocket(defaultSocket, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN));
  expect(defaults.timers.some((timer) => timer.ms === 30_000 && !timer.cleared)).toBe(true);
  defaultSocket.close();

  for (const key of ["paired", "access", "trusted", "sender"] as const) {
    let paired = true;
    let access: "full" | "controlled" = "full";
    let trusted = true;
    let sender: string | null = "host-b";
    const made = makeLive({
      ownAccess: () => access,
      isTrustedFull: () => trusted,
      peerSender: () => sender,
      revalidateMs: 5_000,
      pingIntervalMs: 60_000,
    });
    const socket = new FakeSocket();
    made.live.handleSocket(socket, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN), () => paired);
    socket.emit(bSubscribe(`live-${key}`));
    expect(made.live.virtualCount(), key).toBe(1);
    if (key === "paired") paired = false;
    else if (key === "access") access = "controlled";
    else if (key === "trusted") trusted = false;
    else sender = null;
    expect(made.fire(5_000), key).toBe(true);
    expect(socket.closed, key).toBe(true);
    expect(made.live.virtualCount(), key).toBe(0);
  }
});

test("B re-checks pairing, trust and own access on every subscribe, not only at connect", async () => {
  let paired = true;
  const made = makeLive({ revalidateMs: 5_000, pingIntervalMs: 60_000 });
  const socket = new FakeSocket();
  made.live.handleSocket(socket, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN), () => paired);
  socket.emit(bSubscribe("live-r1"));
  expect(made.live.virtualCount()).toBe(1);
  paired = false;
  socket.emit(bSubscribe("live-r2"));
  expect(socket.messages().at(-1)).toEqual({
    type: "error",
    liveId: "live-r2",
    message: "That live subscription is no longer available.",
  });
  expect(made.live.virtualCount()).toBe(1);
  socket.close();
});

test("B refuses to replace a liveId owned by another computer, leaving its virtual client standing", async () => {
  const made = makeLive();
  const socketB = new FakeSocket();
  made.live.handleSocket(socketB, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN));
  socketB.emit(subscribeFrom("live-shared", "host-b", "owner-b-1"));
  expect(made.live.virtualCount()).toBe(1);

  const socketC = new FakeSocket();
  made.live.handleSocket(socketC, { device: "peer-device-2", scopes: [...ALL] }, peerKeyOf(TOKEN));
  socketC.emit(subscribeFrom("live-shared", "host-c", "owner-c-1"));
  expect(socketC.messages().at(-1)).toEqual({
    type: "error",
    liveId: "live-shared",
    message: "That live subscription belongs to another computer.",
  });
  expect(made.live.virtualCount()).toBe(1);
  expect(made.detached).toEqual([]);
  expect(made.live.liveClientFor("live-shared", "host-b", ["read"])?.connection).toBe("mesh-live:live-shared");
  expect(made.live.liveClientFor("live-shared", "host-c", ["read"])).toBeNull();
});

test("B: a stale socket's unsubscribe and late close never kill a replacement subscription on a newer socket", async () => {
  const made = makeLive();
  const stale = new FakeSocket();
  made.live.handleSocket(stale, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN));
  stale.emit(subscribeFrom("live-stale", "host-b", "stale-1"));
  expect(made.live.virtualCount()).toBe(1);

  const fresh = new FakeSocket();
  made.live.handleSocket(fresh, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN));
  fresh.emit(subscribeFrom("live-stale", "host-b", "fresh-1"));
  expect(made.live.virtualCount()).toBe(1);
  // Replacing the virtual client on the fresh socket is the one legitimate removal here.
  made.detached.length = 0;
  made.closedLsp.length = 0;
  made.clearedViewing.length = 0;

  stale.emit(JSON.stringify({ type: "unsubscribe", liveId: "live-stale" }));
  expect(made.live.virtualCount()).toBe(1);
  stale.close();
  expect(made.live.virtualCount()).toBe(1);
  expect(made.detached).toEqual([]);
  expect(made.live.liveClientFor("live-stale", "host-b", ["read"])).not.toBeNull();

  const staleHeard = stale.messages().length;
  made.events.publishThread({ type: "entry", threadId: "t1", index: 0, entry: { User: "hi" } } as unknown as Event, "t1");
  expect(fresh.messages().at(-1)).toEqual({
    type: "event",
    liveId: "live-stale",
    event: { type: "entry", threadId: "t1", index: 0, entry: { User: "hi" } },
  });
  expect(stale.messages()).toHaveLength(staleHeard);
});

test("A: reconnect re-resolves the peer and tears the connection down when it is gone, resyncing acked subs", async () => {
  let peer: { address: string; token: string } | null = { address: "http://127.0.0.1:9999", token: TOKEN };
  const made = makeLive({ peerFor: () => peer });
  const one = clientOf("conn-1");
  await subscribed(made, one.client);
  made.sockets[0]!.close();
  expect(one.sent).toEqual([{ method: "mesh.resync", params: { hostId: "host-b", subscriptionId: "s1" } }]);

  peer = null;
  expect(made.fire(1_000)).toBe(true);
  expect(made.sockets).toHaveLength(1);
  expect(made.live.subscriptionCount()).toBe(0);
  expect(made.live.openTargets()).toEqual([]);
  expect(one.sent).toEqual([
    { method: "mesh.resync", params: { hostId: "host-b", subscriptionId: "s1" } },
    { method: "mesh.resync", params: { hostId: "host-b", subscriptionId: "s1" } },
  ]);
});

test("A: reconnect dials the freshly resolved peer, not the stale one", async () => {
  let peer: { address: string; token: string } | null = { address: "http://127.0.0.1:9999", token: TOKEN };
  const made = makeLive({ peerFor: () => peer });
  const one = clientOf("conn-1");
  await subscribed(made, one.client);
  made.sockets[0]!.close();
  peer = { address: "http://127.0.0.1:8888", token: "new-token" };
  expect(made.fire(1_000)).toBe(true);
  expect(made.sockets).toHaveLength(2);
  expect(made.factoryCalls[1]).toEqual({ url: "ws://127.0.0.1:8888/peer-live?protocol=2", token: "new-token" });
  const fresh = made.sockets[1]!;
  const ask = fresh.messages().find((message) => message["type"] === "subscribe")!;
  expect(
    verifyScopeProof(peerKeyOf("new-token"), ask["proof"], {
      now: NOW,
      nonces: new NonceGuard(),
      peerScopes: ALL,
      method: "mesh.subscribe",
    }).ok,
  ).toBe(true);
});

test("A: a peer or own access lost between subscribing and dialling fails the unacked subscribe at once", async () => {
  const one = clientOf("conn-1");
  let peerCalls = 0;
  const gone = makeLive({ peerFor: () => (++peerCalls === 1 ? { address: "http://127.0.0.1:9999", token: TOKEN } : null) });
  const refused = await Effect.runPromise(
    Effect.result(gone.live.subscribe(one.client, { targetHostId: "host-b", subscriptionId: "s1", threadIds: [] })),
  );
  expect(refused).toMatchObject({
    _tag: "Failure",
    failure: { code: "failed", message: "That peer is no longer a trusted Full host linked from here." },
  });
  expect(gone.sockets).toEqual([]);
  expect(gone.live.subscriptionCount()).toBe(0);

  let accessCalls = 0;
  const lowered = makeLive({ ownAccess: () => (++accessCalls === 1 ? "full" : "controlled") });
  const loweredRefusal = await Effect.runPromise(
    Effect.result(lowered.live.subscribe(one.client, { targetHostId: "host-b", subscriptionId: "s1", threadIds: [] })),
  );
  expect(loweredRefusal).toMatchObject({ _tag: "Failure", failure: { code: "failed" } });
  expect(lowered.sockets).toEqual([]);
  expect(lowered.live.subscriptionCount()).toBe(0);
});

test("A: replacing an unacked subscription fails its waiter instead of leaving it hanging", async () => {
  const made = makeLive();
  const one = clientOf("conn-1");
  const first = Effect.runPromise(
    Effect.result(made.live.subscribe(one.client, { targetHostId: "host-b", subscriptionId: "s1", threadIds: [] })),
  );
  await tick();
  const socket = made.sockets[0]!;
  const second = Effect.runPromise(
    Effect.result(made.live.subscribe(one.client, { targetHostId: "host-b", subscriptionId: "s1", threadIds: [] })),
  );
  await tick();
  const asks = socket.messages().filter((message) => message["type"] === "subscribe");
  expect(asks).toHaveLength(2);
  const secondLiveId = asks[1]!["liveId"] as string;
  socket.emit({ type: "subscribed", liveId: secondLiveId, bootId: "boot-b", seq: 7 });
  expect(await first).toMatchObject({
    _tag: "Failure",
    failure: { code: "failed", message: "The live subscription was replaced or cancelled." },
  });
  expect(await second).toMatchObject({ _tag: "Success", success: { subscriptionId: "s1", liveId: secondLiveId } });
  expect(made.live.subscriptionCount()).toBe(1);
});

test("A: an error for an acked subscription removes it and resyncs its client", async () => {
  const made = makeLive();
  const one = clientOf("conn-1");
  const sub = await subscribed(made, one.client);
  made.sockets[0]!.emit({ type: "error", liveId: sub.liveId, message: "B dropped it." });
  expect(made.live.subscriptionCount()).toBe(0);
  expect(one.sent).toEqual([{ method: "mesh.resync", params: { hostId: "host-b", subscriptionId: "s1" } }]);
});

test("A: reconnect backs off exponentially and a confirmed subscription resets it", async () => {
  const made = makeLive();
  const one = clientOf("conn-1");
  const sub = await subscribed(made, one.client);

  made.sockets[0]!.close();
  expect(made.fire(1_000)).toBe(true);
  expect(made.sockets).toHaveLength(2);
  made.sockets[1]!.close();
  expect(made.fire(2_000)).toBe(true);
  expect(made.sockets).toHaveLength(3);
  made.sockets[2]!.close();
  expect(made.fire(4_000)).toBe(true);
  expect(made.sockets).toHaveLength(4);

  made.sockets[3]!.emit({ type: "subscribed", liveId: sub.liveId, bootId: "boot-b2", seq: 60 });
  made.sockets[3]!.close();
  expect(made.fire(1_000)).toBe(true);
  expect(made.sockets).toHaveLength(5);
});

test("A: a pong-only heartbeat ends a socket whose peer stops answering pongs", async () => {
  const made = makeLive({ pingIntervalMs: 100 });
  const one = clientOf("conn-1");
  await subscribed(made, one.client);
  const socket = made.sockets[0]!;
  expect(socket.pings).toBe(1);
  expect(made.fire(100)).toBe(true);
  expect(socket.pings).toBe(2);
  socket.emitPong();
  expect(made.fire(100)).toBe(true);
  expect(socket.pings).toBe(3);
  expect(made.fire(100)).toBe(true);
  expect(socket.pings).toBe(4);
  expect(socket.closed).toBe(false);
  expect(made.fire(100)).toBe(true);
  expect(socket.terminated).toBe(true);
  expect(socket.closed).toBe(true);
});

test("B: a pong-only heartbeat ends a socket whose peer stops answering pongs", async () => {
  const made = makeLive({ pingIntervalMs: 100 });
  const socket = new FakeSocket();
  made.live.handleSocket(socket, { device: "peer-device", scopes: [...ALL] }, peerKeyOf(TOKEN));
  expect(socket.pings).toBe(1);
  socket.emit(bSubscribe("live-heartbeat"));
  expect(made.live.virtualCount()).toBe(1);
  expect(made.fire(100)).toBe(true);
  expect(socket.pings).toBe(2);
  expect(made.fire(100)).toBe(true);
  expect(socket.terminated).toBe(true);
  expect(socket.closed).toBe(true);
  expect(made.live.virtualCount()).toBe(0);
});

test("the default socket factory survives a refused connection instead of throwing it", async () => {
  const timers: { fn: () => void; ms: number }[] = [];
  const live = createMeshLive({
    sourceHostId: "host-a",
    events: new EventBus(),
    ownAccess: () => "full",
    peerFor: () => ({ address: "http://127.0.0.1:1", token: TOKEN }),
    setTimer: (fn, ms) => {
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: () => undefined,
  });
  const one = clientOf("conn-1");
  const pending = Effect.runPromise(
    Effect.result(live.subscribe(one.client, { targetHostId: "host-b", subscriptionId: "s1", threadIds: [] })),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await pending).toMatchObject({ _tag: "Failure", failure: { code: "failed" } });
  expect(live.subscriptionCount()).toBe(0);
});
