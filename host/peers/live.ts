import { randomUUID } from "node:crypto";

import { Deferred, Effect, Exit } from "effect";
import { WebSocket } from "ws";

import type { Event } from "@/protocol/Event";
import type { NetworkAccess } from "@/protocol/NetworkMember";

import { refuse, type RpcError } from "../base/errors.ts";
import { at, isObject, text } from "../base/json.ts";
import { PROTOCOL_VERSION } from "../base/protocol.ts";
import { v7 } from "../base/uuid.ts";
import type { EventBus, Published } from "../core/events.ts";
import { withoutImages } from "../harness/thread/entry.ts";
import type { Identity } from "../server/auth.ts";
import type { Client } from "../server/client.ts";
import { Outbox, SentText } from "../server/outbox.ts";
import {
  NonceGuard,
  PROOF_TTL_MS,
  proxyOriginFor,
  proofForToken,
  sortedScopes,
  verifyScopeProof,
  type MeshPeerEnd,
} from "./proxy.ts";

/**
 * The live event stream to a linked Full host (`peer-live-v1`).
 *
 * A side: one WebSocket per target host (`GET /peer-live`), ref-counted across its clients, opened lazily and closed
 * after an idle minute with no subscriptions. Each `mesh.subscribe` becomes a `liveId` on B; B's events for it are
 * pumped to the owning client through its outbox as `mesh.event`, and a dropped socket earns that client a
 * `mesh.resync` while A reconnects and resubscribes.
 *
 * B side: one virtual `Client` per `liveId`, created only from a verified scope proof carried over the
 * bearer-authenticated socket, subscribed to B's `EventBus` with the same filtering a real socket gets: its
 * threads, its terminal/lsp output, and workspace summaries only when it asked for the workspace.
 */

export const LIVE_IDLE_MS = 60_000;
export const LIVE_RETRY_MS = 1_000;
/** How often B re-checks a `/peer-live` socket may still stand: peer paired, trusted Full, and this host Full. */
export const LIVE_REVALIDATE_MS = 30_000;
/** Pong-only heartbeat cadence for a `/peer-live` socket, either side. */
export const LIVE_PING_MS = 15_000;
/** Unanswered heartbeats after which a `/peer-live` socket is ended. */
export const LIVE_MAX_MISSED_PINGS = 2;

/** The slice of a WebSocket the A side drives, so tests can stand in for B (and a fake for a real socket). */
export interface LiveSocketLike {
  readonly send: (data: string, onFlushed?: () => void) => void;
  readonly close: () => void;
  readonly onMessage: (callback: (data: string) => void) => void;
  readonly onClose: (callback: () => void) => void;
  readonly ping?: () => void;
  readonly onPong?: (callback: () => void) => void;
  readonly terminate?: () => void;
  readonly bufferedAmount?: () => number;
}

export interface MeshLiveNeeds {
  readonly sourceHostId: string;
  readonly events: EventBus;
  readonly ownAccess: () => NetworkAccess;
  /** A directly linked trusted Full peer's end, or null (peer's `meshPeer`). */
  readonly peerFor: (hostId: string) => MeshPeerEnd | null;
  /** The host a peer device's calls carry (peer's `peerSender`), for the B side. */
  readonly peerSender?: (caller: Identity) => string | null;
  readonly isTrustedFull?: (hostId: string) => boolean;
  readonly clientIdOf?: (deviceId: string | null) => string;
  readonly now?: () => number;
  readonly nonces?: NonceGuard;
  readonly randomNonce?: () => string;
  readonly socketFactory?: (url: string, token: string) => LiveSocketLike;
  readonly fork?: (effect: Effect.Effect<unknown>) => void;
  /** Let a removed virtual client's terminals run on detached (its durable terminals, Wave 2 semantics). */
  readonly detachConnection?: (connection: string) => Effect.Effect<void>;
  /** End what a removed virtual client opened that dies with its socket (language servers). */
  readonly closeConnection?: (connection: string) => Effect.Effect<void>;
  /** Drop what a removed virtual client was showing, so it stops counting as a viewer of its sessions. */
  readonly clearViewing?: (connection: string) => void;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
  readonly idleMs?: number;
  readonly retryMs?: number;
  readonly subscribeTimeoutMs?: number;
  /** B-side revalidation cadence for an open socket; defaults to {@link LIVE_REVALIDATE_MS}. */
  readonly revalidateMs?: number;
  /** Pong-only heartbeat cadence on both sides; defaults to {@link LIVE_PING_MS}. */
  readonly pingIntervalMs?: number;
  /** Unanswered heartbeats tolerated before a socket is ended; defaults to {@link LIVE_MAX_MISSED_PINGS}. */
  readonly maxMissedPings?: number;
}

export interface LiveSubscription {
  readonly subscriptionId: string;
  readonly bootId: string;
  readonly seq: number;
  readonly liveId: string;
}

export interface MeshLive {
  /** `mesh.subscribe` on A. Answers B's boot identity once B holds the virtual client. */
  readonly subscribe: (client: Client, params: unknown) => Effect.Effect<LiveSubscription, RpcError>;
  /** `mesh.unsubscribe` on A. Idempotent: an unknown subscription is already gone. */
  readonly unsubscribe: (client: Client, params: unknown) => Effect.Effect<null, RpcError>;
  /** A client socket went away: drop every subscription it owned, detaching what they held open on B. */
  readonly disconnect: (connection: string) => Effect.Effect<void>;
  /** The liveId of this caller's subscription to this target: the explicit one when it is theirs, else their latest. */
  readonly liveIdFor: (client: Client, targetHostId: string, explicit?: string) => string | null;
  /** `GET /peer-live` on B: serve one authenticated peer socket's subscriptions. */
  readonly handleSocket: (socket: LiveSocketLike, caller: Identity, tokenHash: string, stillPaired?: () => boolean) => void;
  /** B's virtual client for a proxied call bound to `liveId`, wearing these scopes, or null. */
  readonly liveClientFor: (liveId: string, sourceHostId: string, scopes: readonly string[]) => Client | null;
  readonly openTargets: () => string[];
  readonly subscriptionCount: () => number;
  readonly virtualCount: () => number;
}

interface ASub {
  readonly subscriptionId: string;
  readonly liveId: string;
  readonly targetHostId: string;
  readonly connectionId: string;
  readonly client: Client;
  readonly threadIds: readonly string[];
  readonly workspace: boolean;
  readonly appends: boolean;
  readonly lazyImages: boolean;
  bootId: string;
  seq: number;
  acked: boolean;
  readonly ack: Deferred.Deferred<{ readonly bootId: string; readonly seq: number }, RpcError>;
}

interface AConnection {
  readonly targetHostId: string;
  peer: MeshPeerEnd;
  socket: LiveSocketLike | null;
  subs: Map<string, ASub>;
  idleTimer: unknown;
  retryTimer: unknown;
  closedByIdle: boolean;
  retryAttempt: number;
  heartbeatStop: (() => void) | null;
}

interface VirtualEntry {
  readonly liveId: string;
  readonly sourceHostId: string;
  readonly client: Client;
  readonly workspace: boolean;
  readonly socket: LiveSocketLike;
  readonly outbox: Outbox;
  readonly sentText: SentText;
  sending: boolean;
  unsubscribe: () => void;
  /** Shared with the virtual client's `isGone`, so ending the entry ends what it opened. */
  readonly state: { gone: boolean };
}

const lighter = (event: Event): Event => (event.type === "entry" ? { ...event, entry: withoutImages(event.entry) } : event);

const defaultSocketFactory = (url: string, token: string): LiveSocketLike => {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const queued: string[] = [];
  // A refused or unreachable peer must never take the host down with an unhandled socket error.
  ws.on("error", () => undefined);
  ws.on("open", () => {
    for (const data of queued.splice(0)) ws.send(data);
  });
  return {
    send: (data, onFlushed) => {
      if (ws.readyState === 1) ws.send(data, () => onFlushed?.());
      else {
        queued.push(data);
        onFlushed?.();
      }
    },
    bufferedAmount: () => ws.bufferedAmount,
    close: () => {
      try {
        ws.close();
      } catch {
        // Already gone.
      }
    },
    onMessage: (callback) => ws.on("message", (data) => callback((data as Buffer).toString("utf8"))),
    onClose: (callback) => ws.on("close", () => callback()),
    ping: () => {
      try {
        ws.ping();
      } catch {
        // The close handler or the next heartbeat tick ends it.
      }
    },
    onPong: (callback) => {
      ws.on("pong", () => callback());
    },
    terminate: () => {
      try {
        ws.terminate();
      } catch {
        // Already gone.
      }
    },
  };
};

const liveUrl = (address: string): string =>
  `${address.replace(/^http:/, "ws:").replace(/^https:/, "wss:")}/peer-live?protocol=${PROTOCOL_VERSION}`;

export function createMeshLive(needs: MeshLiveNeeds): MeshLive {
  const now = needs.now ?? Date.now;
  const nonces = needs.nonces ?? new NonceGuard();
  const idleMs = needs.idleMs ?? LIVE_IDLE_MS;
  const retryMs = needs.retryMs ?? LIVE_RETRY_MS;
  const subscribeTimeoutMs = needs.subscribeTimeoutMs ?? 30_000;
  const revalidateMs = needs.revalidateMs ?? LIVE_REVALIDATE_MS;
  const pingIntervalMs = needs.pingIntervalMs ?? LIVE_PING_MS;
  const maxMissedPings = needs.maxMissedPings ?? LIVE_MAX_MISSED_PINGS;
  const setTimer =
    needs.setTimer ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
  const clearTimer = needs.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const socketFactory = needs.socketFactory ?? defaultSocketFactory;
  const fork =
    needs.fork ??
    ((effect: Effect.Effect<unknown>) => void Effect.runPromise(effect).catch(() => undefined));

  // ---- A side: subscriptions this host holds open on peers -------------------------------------------------------

  const aConnections = new Map<string, AConnection>();
  const aByKey = new Map<string, ASub>();
  const keyOf = (connectionId: string, subscriptionId: string): string => `${connectionId}\0${subscriptionId}`;

  const clearIdle = (conn: AConnection): void => {
    if (conn.idleTimer !== null && conn.idleTimer !== undefined) clearTimer(conn.idleTimer);
    conn.idleTimer = null;
  };
  const clearRetry = (conn: AConnection): void => {
    if (conn.retryTimer !== null && conn.retryTimer !== undefined) clearTimer(conn.retryTimer);
    conn.retryTimer = null;
  };

  /** Pong-only heartbeat: a message proves a peer can send, only a pong proves it is still reading. */
  const startHeartbeat = (socket: LiveSocketLike): (() => void) => {
    if (socket.ping === undefined || socket.onPong === undefined) return () => undefined;
    let missed = 0;
    let stopped = false;
    let timer: unknown = null;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      if (timer !== null && timer !== undefined) clearTimer(timer);
      timer = null;
    };
    const endSocket = (): void => {
      try {
        if (socket.terminate !== undefined) socket.terminate();
        else socket.close();
      } catch {
        // Already gone.
      }
      stop();
    };
    function schedule(): void {
      if (stopped) return;
      timer = setTimer(tick, pingIntervalMs);
    }
    function tick(): void {
      timer = null;
      if (stopped) return;
      if (missed >= maxMissedPings) return endSocket();
      missed += 1;
      try {
        socket.ping!();
      } catch {
        return endSocket();
      }
      schedule();
    }
    socket.onPong(() => {
      missed = 0;
    });
    missed += 1;
    try {
      socket.ping!();
    } catch {
      endSocket();
      return stop;
    }
    schedule();
    return stop;
  };

  const scheduleIdle = (conn: AConnection): void => {
    clearIdle(conn);
    if (conn.subs.size > 0) return;
    conn.idleTimer = setTimer(() => {
      conn.idleTimer = null;
      if (conn.subs.size > 0) return;
      conn.closedByIdle = true;
      clearRetry(conn);
      conn.heartbeatStop?.();
      conn.heartbeatStop = null;
      const socket = conn.socket;
      conn.socket = null;
      if (aConnections.get(conn.targetHostId) === conn) aConnections.delete(conn.targetHostId);
      try {
        socket?.close();
      } catch {
        // Already gone.
      }
    }, idleMs);
  };

  const sendSubscribe = (conn: AConnection, sub: ASub): void => {
    if (conn.socket === null) return;
    const proof = proofForToken(conn.peer.token, {
      sourceHostId: needs.sourceHostId,
      clientDeviceId: sub.client.identity.device ?? "",
      clientId: needs.clientIdOf?.(sub.client.identity.device) ?? "",
      method: "mesh.subscribe",
      scopes: sortedScopes(sub.client.identity.scopes),
      exp: now() + PROOF_TTL_MS,
      nonce: needs.randomNonce?.() ?? randomUUID(),
    });
    try {
      conn.socket.send(
        JSON.stringify({
          type: "subscribe",
          liveId: sub.liveId,
          proof,
          threadIds: sub.threadIds,
          workspace: sub.workspace,
          appends: sub.appends,
          lazyImages: sub.lazyImages,
        }),
      );
    } catch {
      // The close handler resubscribes everything once the socket comes back.
    }
  };

  const removeSub = (conn: AConnection, sub: ASub, notifyB: boolean): void => {
    if (conn.subs.get(sub.liveId) !== sub) return;
    conn.subs.delete(sub.liveId);
    const key = keyOf(sub.connectionId, sub.subscriptionId);
    if (aByKey.get(key) === sub) aByKey.delete(key);
    // A caller still waiting for B to confirm must not hang until the subscribe timeout.
    if (!sub.acked)
      Deferred.doneUnsafe(sub.ack, Exit.fail(refuse("failed", "The live subscription was replaced or cancelled.")));
    if (notifyB && conn.socket !== null) {
      try {
        conn.socket.send(JSON.stringify({ type: "unsubscribe", liveId: sub.liveId }));
      } catch {
        // B drops the virtual client when this socket closes anyway.
      }
    }
    if (conn.subs.size === 0) scheduleIdle(conn);
  };

  /** This host may no longer reach the target at all: fail what B never confirmed, resync the rest, and let the
   * connection go rather than redialling it with a stale peer or without Full access of our own. */
  const teardownConnection = (conn: AConnection): void => {
    clearRetry(conn);
    conn.heartbeatStop?.();
    conn.heartbeatStop = null;
    const socket = conn.socket;
    conn.socket = null;
    for (const sub of Array.from(conn.subs.values())) {
      const acked = sub.acked;
      if (!acked)
        Deferred.doneUnsafe(
          sub.ack,
          Exit.fail(refuse("failed", "That peer is no longer a trusted Full host linked from here.")),
        );
      removeSub(conn, sub, false);
      if (acked)
        sub.client.sendMesh?.({
          method: "mesh.resync",
          params: { hostId: conn.targetHostId, subscriptionId: sub.subscriptionId },
        });
    }
    clearIdle(conn);
    clearRetry(conn);
    conn.closedByIdle = true;
    if (aConnections.get(conn.targetHostId) === conn) aConnections.delete(conn.targetHostId);
    try {
      socket?.close();
    } catch {
      // Already gone.
    }
  };

  const onAData = (conn: AConnection, raw: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObject(message)) return;
    const liveId = text(message["liveId"]);
    if (liveId === null) return;
    const sub = conn.subs.get(liveId);
    if (sub === undefined) return;
    if (message["type"] === "subscribed") {
      conn.retryAttempt = 0;
      sub.bootId = text(message["bootId"]) ?? sub.bootId;
      const seq = message["seq"];
      if (typeof seq === "number" && Number.isFinite(seq)) sub.seq = seq;
      sub.acked = true;
      Deferred.doneUnsafe(sub.ack, Exit.succeed({ bootId: sub.bootId, seq: sub.seq }));
      return;
    }
    if (message["type"] === "event") {
      const event = message["event"];
      if (!isObject(event)) return;
      sub.client.sendMesh?.({
        method: "mesh.event",
        params: { hostId: conn.targetHostId, subscriptionId: sub.subscriptionId, event },
      });
      return;
    }
    if (message["type"] === "resync") {
      sub.client.sendMesh?.({
        method: "mesh.resync",
        params: { hostId: conn.targetHostId, subscriptionId: sub.subscriptionId },
      });
      return;
    }
    if (message["type"] === "error") {
      if (sub.acked) {
        const subscriptionId = sub.subscriptionId;
        removeSub(conn, sub, true);
        sub.client.sendMesh?.({
          method: "mesh.resync",
          params: { hostId: conn.targetHostId, subscriptionId },
        });
      } else {
        Deferred.doneUnsafe(
          sub.ack,
          Exit.fail(refuse("failed", text(message["message"]) ?? "That host refused the live subscription.")),
        );
      }
    }
  };

  const onASocketClose = (conn: AConnection, socket: LiveSocketLike): void => {
    if (conn.socket !== socket) return;
    conn.socket = null;
    conn.heartbeatStop?.();
    conn.heartbeatStop = null;
    if (conn.closedByIdle || aConnections.get(conn.targetHostId) !== conn) return;
    if (conn.subs.size === 0) {
      scheduleIdle(conn);
      return;
    }
    // A subscription B never confirmed is gone with the socket; the rest are told to resync, then re-made.
    for (const sub of Array.from(conn.subs.values())) {
      if (!sub.acked) {
        removeSub(conn, sub, false);
        Deferred.doneUnsafe(sub.ack, Exit.fail(refuse("failed", "That host went away before the live subscription stood.")));
      }
    }
    for (const sub of conn.subs.values()) {
      sub.client.sendMesh?.({
        method: "mesh.resync",
        params: { hostId: conn.targetHostId, subscriptionId: sub.subscriptionId },
      });
    }
    if (conn.subs.size === 0) return;
    scheduleReconnect(conn);
  };

  const scheduleReconnect = (conn: AConnection): void => {
    clearRetry(conn);
    if (conn.subs.size === 0 || aConnections.get(conn.targetHostId) !== conn) return;
    const delay = Math.min(Math.max(retryMs, 15_000), retryMs * 2 ** conn.retryAttempt);
    conn.retryAttempt += 1;
    conn.retryTimer = setTimer(() => {
      conn.retryTimer = null;
      if (conn.subs.size === 0 || aConnections.get(conn.targetHostId) !== conn) return;
      try {
        // `ensureConnection` re-checks access and the peer before dialling, and tears the connection down
        // (returning null) when either has gone away, so there is nothing left to retry then.
        ensureConnection(conn);
      } catch {
        scheduleReconnect(conn);
      }
    }, delay);
  };

  const ensureConnection = (conn: AConnection): LiveSocketLike | null => {
    if (conn.socket !== null) return conn.socket;
    clearRetry(conn);
    // Never redial with a stale peer, or after this host stopped being Full: resolve the peer afresh.
    const fresh = needs.peerFor(conn.targetHostId);
    if (needs.ownAccess() !== "full" || fresh === null) {
      teardownConnection(conn);
      return null;
    }
    conn.peer = fresh;
    conn.closedByIdle = false;
    const socket = socketFactory(liveUrl(conn.peer.address), conn.peer.token);
    conn.socket = socket;
    conn.heartbeatStop = startHeartbeat(socket);
    socket.onMessage((data) => onAData(conn, data));
    socket.onClose(() => onASocketClose(conn, socket));
    for (const sub of conn.subs.values()) sendSubscribe(conn, sub);
    return socket;
  };

  const subscribe: MeshLive["subscribe"] = (client, params) =>
    Effect.gen(function* () {
      const asked = isObject(params) ? params : {};
      const targetHostId = text(at(asked, "targetHostId"));
      const subscriptionId = text(at(asked, "subscriptionId"));
      if (targetHostId === null || targetHostId === "") return yield* refuse("bad_request", "mesh.subscribe needs a targetHostId.");
      if (subscriptionId === null || subscriptionId === "") return yield* refuse("bad_request", "mesh.subscribe needs a subscriptionId.");
      if (needs.ownAccess() !== "full") return yield* refuse("forbidden", "This computer is Controlled only.");
      const peer = needs.peerFor(targetHostId);
      if (peer === null) return yield* refuse("forbidden", "That peer is not a trusted Full host linked from here.");
      const threadIdsRaw = at(asked, "threadIds");
      const threadIds = Array.isArray(threadIdsRaw) ? threadIdsRaw.filter((id): id is string => typeof id === "string") : [];
      const key = keyOf(client.connection, subscriptionId);
      const existing = aByKey.get(key);
      if (existing !== undefined) {
        const old = aConnections.get(existing.targetHostId);
        if (old !== undefined) removeSub(old, existing, true);
      }
      let conn = aConnections.get(targetHostId);
      if (conn === undefined) {
        conn = {
          targetHostId,
          peer,
          socket: null,
          subs: new Map(),
          idleTimer: null,
          retryTimer: null,
          closedByIdle: false,
          retryAttempt: 0,
          heartbeatStop: null,
        };
        aConnections.set(targetHostId, conn);
      } else {
        conn.peer = peer;
      }
      clearIdle(conn);
      const sub: ASub = {
        subscriptionId,
        liveId: v7(),
        targetHostId,
        connectionId: client.connection,
        client,
        threadIds,
        workspace: at(asked, "workspace") === true,
        appends: at(asked, "appends") === true,
        lazyImages: at(asked, "lazyImages") === true,
        bootId: "",
        seq: 0,
        acked: false,
        ack: Deferred.makeUnsafe(),
      };
      conn.subs.set(sub.liveId, sub);
      aByKey.set(key, sub);
      const hadSocket = conn.socket !== null;
      ensureConnection(conn);
      if (hadSocket) sendSubscribe(conn, sub);
      const acked = yield* Effect.raceFirst(
        Deferred.await(sub.ack),
        Effect.andThen(Effect.sleep(subscribeTimeoutMs), Effect.fail(refuse("failed", "That host did not answer the live subscription."))),
      ).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            const current = aConnections.get(targetHostId);
            if (current !== undefined) removeSub(current, sub, true);
          }),
        ),
      );
      return { subscriptionId, bootId: acked.bootId, seq: acked.seq, liveId: sub.liveId };
    });

  const unsubscribe: MeshLive["unsubscribe"] = (client, params) =>
    Effect.suspend(() => {
      const subscriptionId = text(at(params, "subscriptionId"));
      if (subscriptionId === null || subscriptionId === "") return refuse("bad_request", "mesh.unsubscribe needs a subscriptionId.");
      const sub = aByKey.get(keyOf(client.connection, subscriptionId));
      if (sub !== undefined) {
        const conn = aConnections.get(sub.targetHostId);
        if (conn !== undefined) removeSub(conn, sub, true);
      }
      return Effect.succeed(null);
    });

  const disconnect: MeshLive["disconnect"] = (connection) =>
    Effect.sync(() => {
      for (const sub of [...aByKey.values()].filter((held) => held.connectionId === connection)) {
        const conn = aConnections.get(sub.targetHostId);
        if (conn !== undefined) removeSub(conn, sub, true);
        else aByKey.delete(keyOf(sub.connectionId, sub.subscriptionId));
      }
    });

  const liveIdFor: MeshLive["liveIdFor"] = (client, targetHostId, explicit) => {
    let latest: string | null = null;
    for (const sub of aByKey.values()) {
      if (sub.connectionId !== client.connection || sub.targetHostId !== targetHostId) continue;
      if (explicit !== undefined) {
        if (sub.liveId === explicit) return sub.liveId;
      } else latest = sub.liveId;
    }
    return explicit === undefined ? latest : null;
  };

  // ---- B side: virtual clients this host serves to a linked peer ----------------------------------------------

  const virtuals = new Map<string, VirtualEntry>();

  const MAX_VIRTUAL_BUFFERED = 64 * 1024 * 1024;

  const pumpVirtual = (entry: VirtualEntry): void => {
    if (entry.sending || entry.state.gone) return;
    for (;;) {
      if (entry.state.gone) return;
      if ((entry.socket.bufferedAmount?.() ?? 0) > MAX_VIRTUAL_BUFFERED) {
        if (entry.socket.terminate) entry.socket.terminate();
        else entry.socket.close();
        return;
      }
      const next = entry.outbox.next();
      if (next === null) return;
      let words: string;
      if (next.kind === "event") {
        const params = (next.appends ? entry.sentText.append(next.event) : null) ?? next.event;
        words = JSON.stringify({ type: "event", liveId: entry.liveId, event: params });
        if (next.appends) entry.sentText.remember(next.event);
      } else if (next.kind === "resync") {
        words = JSON.stringify({ type: "resync", liveId: entry.liveId });
      } else {
        continue;
      }
      let flushedSync = false;
      let asyncWait = false;
      entry.sending = true;
      try {
        // Sockets with async send callbacks (real ws) pace one frame at a time so Outbox can coalesce bursts.
        if (entry.socket.send.length >= 2) {
          entry.socket.send(words, () => {
            entry.sending = false;
            if (next.kind === "event") next.sent?.();
            if (asyncWait) pumpVirtual(entry);
            else flushedSync = true;
          });
          if (!flushedSync) {
            asyncWait = true;
            return;
          }
        } else {
          entry.socket.send(words);
          entry.sending = false;
          if (next.kind === "event") next.sent?.();
        }
      } catch {
        entry.sending = false;
        // The close handler removes the virtual client.
        return;
      }
    }
  };

  const workspaceEvent = (entry: VirtualEntry, event: Event): boolean => {
    switch (event.type) {
      case "thread":
        return entry.workspace || entry.client.subscriptions.has(event.thread.id);
      case "threadRemoved":
        return entry.workspace || entry.client.subscriptions.has(event.id);
      case "projects":
      case "peers":
      case "harnesses":
      case "usage":
      case "architecture":
      case "filesChanged":
        return entry.workspace;
      default:
        return false;
    }
  };

  const onVirtualEvent = (entry: VirtualEntry, published: Published): void => {
    if (entry.state.gone || published.nativeOnly) return;
    if (published.socket !== null && published.socket !== entry.client.connection) return;
    const { event, thread } = published;
    if (thread === null) {
      // Output addressed to this virtual client (a terminal's, a language server's) is its own, workspace or not.
      if (published.socket === null && !workspaceEvent(entry, event)) return;
      entry.outbox.event(event, false, published.sent);
    } else if (entry.client.subscriptions.has(thread)) {
      entry.outbox.event(entry.client.lazyImages ? lighter(event) : event, entry.client.appends);
    } else return;
    pumpVirtual(entry);
  };

  const removeVirtual = (liveId: string): void => {
    const entry = virtuals.get(liveId);
    if (entry === undefined) return;
    virtuals.delete(liveId);
    entry.state.gone = true;
    entry.unsubscribe();
    try {
      needs.clearViewing?.(entry.client.connection);
    } catch {
      // Presence tidy-up must never break removal.
    }
    if (needs.detachConnection !== undefined) fork(needs.detachConnection(entry.client.connection));
    if (needs.closeConnection !== undefined) fork(needs.closeConnection(entry.client.connection));
  };

  const sendB = (socket: LiveSocketLike, value: unknown): void => {
    try {
      socket.send(JSON.stringify(value));
    } catch {
      // The close handler removes whatever this socket held.
    }
  };

  const handleSubscribe = (
    socket: LiveSocketLike,
    mine: Set<string>,
    sender: string,
    caller: Identity,
    tokenHash: string,
    stillPaired: (() => boolean) | undefined,
    message: Record<string, unknown>,
  ): void => {
    const liveId = text(message["liveId"]) ?? "";
    const refuseB = (words: string): void => sendB(socket, { type: "error", liveId, message: words });
    if (liveId === "") return refuseB("A live subscription needs a liveId.");
    const check = verifyScopeProof(tokenHash, message["proof"], {
      now: now(),
      nonces,
      peerScopes: caller.scopes,
      method: "mesh.subscribe",
    });
    if (!check.ok) return refuseB(check.error.message);
    if (check.proof.sourceHostId !== sender) return refuseB("The live proof was made by another computer.");
    if (!check.scopes.includes("read")) return refuseB("That device may not mesh.subscribe (needs the read scope).");
    const existing = virtuals.get(liveId);
    // A liveId another computer owns is never replaced from under it.
    if (existing !== undefined && existing.sourceHostId !== sender)
      return refuseB("That live subscription belongs to another computer.");
    const stillValid =
      needs.ownAccess() === "full" &&
      (needs.peerSender?.(caller) ?? null) === sender &&
      needs.isTrustedFull?.(sender) !== false &&
      stillPaired?.() !== false;
    if (!stillValid) return refuseB("That live subscription is no longer available.");
    if (existing !== undefined) removeVirtual(liveId);
    const threadIdsRaw = message["threadIds"];
    const threadIds = Array.isArray(threadIdsRaw) ? threadIdsRaw.filter((id): id is string => typeof id === "string") : [];
    const state = { gone: false };
    const entry: VirtualEntry = {
      liveId,
      sourceHostId: sender,
      workspace: message["workspace"] === true,
      socket,
      outbox: new Outbox(),
      sentText: new SentText(),
      sending: false,
      unsubscribe: () => undefined,
      state,
      client: {
        connection: `mesh-live:${liveId}`,
        // The virtual client itself only ever receives: a proxied call bound to it arrives wearing that call's own
        // intersected scopes (see `liveClientFor`), never these.
        identity: { device: caller.device, scopes: ["read"] },
        subscriptions: new Set(threadIds),
        appends: message["appends"] === true,
        lazyImages: message["lazyImages"] === true,
        isGone: () => state.gone,
        proxyOrigin: proxyOriginFor(sender, check.proof.clientDeviceId, check.proof.clientId),
      },
    };
    virtuals.set(liveId, entry);
    mine.add(liveId);
    entry.unsubscribe = needs.events.subscribe((published) => onVirtualEvent(entry, published));
    sendB(socket, { type: "subscribed", liveId, bootId: needs.events.bootId, seq: needs.events.seq });
  };

  const handleSocket: MeshLive["handleSocket"] = (socket, caller, tokenHash, stillPaired) => {
    const close = (): void => {
      try {
        socket.close();
      } catch {
        // Already gone.
      }
    };
    if (needs.ownAccess() !== "full") return close();
    const sender = needs.peerSender?.(caller) ?? null;
    if (sender === null) return close();
    if (needs.isTrustedFull !== undefined && !needs.isTrustedFull(sender)) return close();
    const stillValid = (): boolean =>
      needs.ownAccess() === "full" &&
      (needs.peerSender?.(caller) ?? null) === sender &&
      needs.isTrustedFull?.(sender) !== false &&
      stillPaired?.() !== false;
    const mine = new Set<string>();
    let stopped = false;
    let revalidateTimer: unknown = null;
    const heartbeatStop = startHeartbeat(socket);
    const stopTimers = (): void => {
      stopped = true;
      if (revalidateTimer !== null && revalidateTimer !== undefined) clearTimer(revalidateTimer);
      revalidateTimer = null;
      heartbeatStop();
    };
    const scheduleRevalidate = (): void => {
      if (stopped) return;
      revalidateTimer = setTimer(() => {
        revalidateTimer = null;
        if (stopped) return;
        // Revocation, a lowered peer, or this host no longer Full ends the socket (and its virtual clients).
        if (!stillValid()) return close();
        scheduleRevalidate();
      }, revalidateMs);
    };
    scheduleRevalidate();
    socket.onMessage((data) => {
      let message: unknown;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!isObject(message)) return;
      if (message["type"] === "subscribe") {
        handleSubscribe(socket, mine, sender, caller, tokenHash, stillPaired, message);
      } else if (message["type"] === "unsubscribe") {
        const liveId = text(message["liveId"]);
        if (liveId !== null && mine.delete(liveId) && virtuals.get(liveId)?.socket === socket) removeVirtual(liveId);
      }
    });
    socket.onClose(() => {
      stopTimers();
      // Only virtual clients still bound to this socket go: a replacement on a newer socket must survive.
      for (const liveId of Array.from(mine))
        if (virtuals.get(liveId)?.socket === socket) removeVirtual(liveId);
      mine.clear();
    });
  };

  const liveClientFor: MeshLive["liveClientFor"] = (liveId, sourceHostId, scopes) => {
    const entry = virtuals.get(liveId);
    if (entry === undefined || entry.state.gone || entry.sourceHostId !== sourceHostId) return null;
    // Same connection, same subscription set, this call's scopes: terminals and language servers opened under the
    // live client are owned by its connection, so the proxied call must arrive wearing exactly it.
    return { ...entry.client, identity: { device: entry.client.identity.device, scopes: [...scopes] } };
  };

  return {
    subscribe,
    unsubscribe,
    disconnect,
    liveIdFor,
    handleSocket,
    liveClientFor,
    openTargets: () => [...aConnections.keys()],
    subscriptionCount: () => aByKey.size,
    virtualCount: () => virtuals.size,
  };
}
