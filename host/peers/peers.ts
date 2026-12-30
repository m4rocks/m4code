import { isIP } from "node:net";

import { Effect, Queue, Semaphore, type Scope } from "effect";

import type { NetworkAccess, NetworkMember } from "@/protocol/NetworkMember";
import type { PeerInvite } from "@/protocol/PeerInvite";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { UpdateCommand, UpdateState } from "@/protocol/UpdateState";

import { failure, messageOf, refuse, type Failure, RpcError } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { CAPABILITIES, LINKING_AT_ONCE } from "../base/protocol.ts";
import type { Host, Peers } from "../host.ts";
import type { PeerCalls } from "../rpc/host-methods.ts";
import { hashToken, type Identity } from "../server/auth.ts";
import type { Paired, PeerAnswer, PeerPath } from "../server/http.ts";
import type { StoredPeer } from "../store/peers.ts";
import * as d from "../store/decode.ts";
import { parseSelector, type UpdateOptions } from "../rpc/update-methods.ts";
import { createMesh } from "./mesh.ts";
import { createNetwork } from "./network.ts";
import { createSharedSync, isSharedSetting, type SyncNeeds } from "./sync.ts";
import { decodeSync, describedMachine, reported, updateState, type SyncPayload } from "./wire.ts";

const loopback = (host: string) => host === "localhost" || host === "::1" || (host.startsWith("127.") && isIP(host) === 4);
export const normalizePeerOrigin = (raw: string): Effect.Effect<string, RpcError> =>
  Effect.suspend(() => {
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (trimmed === "") return refuse("bad_request", "Enter a host address.");
    const bare = trimmed.split("/")[0] ?? "";
    const name = bare.startsWith("[") ? bare.split("]")[0]!.slice(1) : bare.split(":")[0]!;
    let url: URL;
    try {
      url = new URL(
        trimmed.includes("://") ? trimmed : `${name.toLowerCase().endsWith(".ts.net") ? "https" : "http"}://${trimmed}`,
      );
    } catch {
      return refuse("bad_request", "That address is not a valid URL.");
    }
    const scheme =
      url.protocol === "http:" || url.protocol === "ws:"
        ? "http:"
        : url.protocol === "https:" || url.protocol === "wss:"
          ? "https:"
          : null;
    if (scheme === null) return refuse("bad_request", "Use an http:// or https:// address.");
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "") return refuse("bad_request", "That address has no host name.");
    if (host.length > 253) return refuse("bad_request", "That address is too long.");
    const parts = host.split(".").map(Number);
    const tailnet =
      host.endsWith(".ts.net") ||
      (isIP(host) === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! < 128) ||
      (isIP(host) === 6 && host.startsWith("fd7a:115c:a1e0:"));
    if (!tailnet && !loopback(host))
      return refuse("bad_request", "Remote devices must be on a Tailscale network (*.ts.net or 100.64.x.x).");
    return Effect.succeed(`${scheme}//${url.hostname}${url.port === "" ? "" : `:${url.port}`}`);
  });

/** Skills and sessions travel along, so an answer can be long; the old app read as much. */
const MAX_REPLY = 10 * 1024 * 1024;

/** The other host answered, and said no. Carries the HTTP status so a caller can tell an old host from a refusal. */
export class PeerRefusal extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export interface PeerTransport {
  readonly request: (
    method: "GET" | "POST",
    url: string,
    token: string | null,
    body: unknown,
    patienceMs?: number,
  ) => Effect.Effect<unknown, Failure>;
}

export const transport: PeerTransport = {
  request: (method, url, token, body, patienceMs = 6_000) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(url, {
          method,
          signal,
          // A linked desktop never sends its caller, and the token it carries, somewhere else.
          redirect: "error",
          headers: { "Content-Type": "application/json", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
          ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
        });
        return { ok: response.ok, status: response.status, raw: await readReply(response) };
      },
      catch: (e) => {
        // fetch only says "fetch failed"; the reason is in its cause.
        const why = e instanceof Error && e.cause instanceof Error && e.cause.message !== "" ? e.cause : e;
        return failure(`Could not reach ${url}: ${messageOf(why)}`, e);
      },
    }).pipe(
      Effect.timeoutOrElse({ duration: patienceMs, orElse: () => Effect.fail(failure(`Could not reach ${url}: timed out`)) }),
      Effect.flatMap(({ ok, status, raw }) => {
        let value: unknown;
        try {
          value = JSON.parse(raw);
        } catch {
          if (ok) return Effect.fail(failure(`Invalid reply from ${url}: it is not JSON`));
        }
        if (ok) return Effect.succeed(value);
        const why = (text(at(value, "error")) || raw.trim()).slice(0, 500) || `HTTP ${status}`;
        return Effect.fail(failure(why, new PeerRefusal(why, status)));
      }),
    ),
};

async function readReply(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_REPLY) throw new Error("its answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** It answered the last time it was asked. */
export const isReachable = (peer: StoredPeer): boolean => peer.lastReachedAt !== null && peer.lastError === null;

/** The live-mesh capabilities this host advertises to linked peers in every sync. */
export const LIVE_CAPABILITIES: readonly string[] = CAPABILITIES.filter((name) =>
  ["peer-proxy-v1", "peer-live-v1", "warm-subscriptions-v1", "terminal-reattach-v1"].includes(name),
);

/** Whether a peer advertising `caps` can take live proxy calls and the live event stream. */
export const liveCapable = (caps: readonly string[] | undefined): boolean =>
  caps !== undefined && caps.includes("peer-proxy-v1") && caps.includes("peer-live-v1");

export interface PeerNeeds extends SyncNeeds {
  readonly transport?: PeerTransport;
  readonly pullReplicas?: (peer: StoredPeer) => void;
  /**
   * Runs an update action on this host, for a `/peer-update` call: wired to the same local executor the `update.*`
   * methods use, so a relayed action and a local one dispatch identically. Defaults to the app command alone.
   */
  readonly runUpdate?: (action: UpdateCommand, options: UpdateOptions) => Effect.Effect<UpdateState, RpcError>;
}
export interface PeerService extends PeerCalls, Peers {
  readonly recordChange: (path: string, value: unknown) => void;
  readonly recordUpsert: ReturnType<typeof createSharedSync>["recordUpsert"];
  readonly recordRemove: ReturnType<typeof createSharedSync>["recordRemove"];
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  readonly paired: (pairing: Paired) => Effect.Effect<string | null>;
  readonly stampOf: (hostId: string) => number | null;
  readonly peer: (path: PeerPath, caller: Identity, body: unknown) => Effect.Effect<PeerAnswer>;
  /** Why a computer may not use a peer route, whichever part of the host answers it, or null. */
  readonly refusal: (path: PeerPath, caller: Identity) => PeerAnswer | null;
  readonly syncPeer: (id: string) => Effect.Effect<void, Failure>;
  readonly build: () => SyncPayload;
  /** A directly linked, trusted Full peer's normalized origin and outbound bearer token, or null when this host may
   * not proxy to it (not linked, Controlled, removed, or this host is itself Controlled). */
  readonly meshPeer: (hostId: string) => { readonly address: string; readonly token: string } | null;
  /** That peer's normalized origin alone, or null on the same terms as `meshPeer`. */
  readonly trustedPeerOrigin: (hostId: string) => string | null;
  /** The outbound bearer token this host authenticates to that peer with, or null on the same terms. */
  readonly peerTokenForB: (hostId: string) => string | null;
  /** Whether `hostId` is a trusted Full member and this host is Full itself. */
  readonly isTrustedFull: (hostId: string) => boolean;
  /** The host a peer device's calls carry, or null when the caller is no linked computer's device. */
  readonly peerSender: (caller: Identity) => string | null;
  /**
   * The HMAC key both sides can compute for an inbound peer token: this host stores only `sha256(token)` as the
   * device's `token_hash`, and the sender computes that same hash from the token it holds. Verified here against
   * the stored row (via `auth.check`), so the returned hash is the stored one.
   */
  readonly inboundPeerTokenHash: (token: string) => string | null;
}

const alreadyFull = (name: string): string => `${name} already has Full access in your network. Change its access there instead.`;
const LEFT_MEANWHILE = "This computer left its network meanwhile. Pair it again.";
const CHANGED_MEANWHILE = "That computer changed while linking.";
const CONTROLLED_ONLY = "This computer is Controlled only. Add devices from one with Full access.";
const CONTROLLED_PAIR =
  "This code is for a computer that is Controlled only. Open a Full access code for a phone or browser.";
const ALREADY_IN_NETWORK = "This computer already belongs to a network. Leave it first.";
/** Removed computers that have not heard it yet: how to reach each, by its id. */
const FAREWELLS = "network_farewells";
const REMOVED_REFUSAL = "This computer was removed from the network.";

export function createPeers(host: Host, needs: PeerNeeds): PeerService {
  const now = needs.now ?? Date.now;
  const network = createNetwork({ db: host.db, environmentId: host.environmentId, now });
  const shared = createSharedSync(host, { ...needs, now, network });
  const http = needs.transport ?? transport;
  /** Live-mesh capabilities each linked host last advertised, by host id. Only what syncs said is recorded. */
  const liveCaps = new Map<string, readonly string[]>();
  /** Every sync this host sends, carrying its own live capabilities and what it knows of each named peer's. */
  const buildPayload = (trimmed = false): SyncPayload => {
    const payload = shared.build(trimmed);
    return {
      ...payload,
      liveCapabilities: [...LIVE_CAPABILITIES],
      peers: payload.peers.map((peer) => {
        const caps = liveCaps.get(peer.hostId);
        return caps === undefined ? peer : { ...peer, liveCapabilities: [...caps] };
      }),
    };
  };
  const runUpdate = needs.runUpdate ?? ((action: UpdateCommand) => host.updates.command(action));
  const wake = Effect.runSync(Queue.sliding<void>(1));
  let started = false;
  let leavingFull = false;
  let loweringSelf = false;
  let mesh: ReturnType<typeof createMesh> | null = null;
  const scheduleMesh = () => {
    if (mesh !== null) host.fork(mesh.trigger);
  };
  // One sync per peer at a time: concurrent pushes must not race their replies and announce the same status twice.
  const syncLocks = new Map<string, Semaphore.Semaphore>();
  const syncLock = (id: string): Semaphore.Semaphore => {
    let lock = syncLocks.get(id);
    if (lock === undefined) {
      lock = Effect.runSync(Semaphore.make(1));
      syncLocks.set(id, lock);
    }
    return lock;
  };
  /** One link or paired request per peer at a time, so two desktops linking at once settle deterministically. */
  const linkLocks = new Map<string, Semaphore.Semaphore>();
  const linkLock = (id: string): Semaphore.Semaphore => {
    let lock = linkLocks.get(id);
    if (lock === undefined) {
      lock = Effect.runSync(Semaphore.make(1));
      linkLocks.set(id, lock);
    }
    return lock;
  };
  const linking = new Set<string>();
  /** Peer tokens that answered 401: our token there is dead until mesh relinks through another member. */
  const deadTokens = new Map<string, string>();
  /** Who was already removed or lowered, so only news of it closes the open codes. */
  const blocked = new Set<string>();
  const isBlocked = (member: NetworkMember) => member.removed || member.access === "controlled";
  const blockedKey = ({ kind, id, removed }: NetworkMember) => `${kind}:${id}:${removed ? "removed" : "controlled"}`;
  for (const member of network.members()) if (isBlocked(member)) blocked.add(blockedKey(member));
  const decode = <A>(raw: unknown, from: d.Decoder<A>): Effect.Effect<A, Failure> =>
    Effect.try({ try: () => from(raw), catch: (e) => failure(messageOf(e), e) });
  const post = (address: string, route: string, token: string | null, body: unknown) =>
    http.request("POST", `${address}${route}`, token, body);
  /** A summary's live-mesh fields: the advertised caps when known, and whether the peer can be proxied to live. */
  const liveFieldsOf = (hostId: string, live: boolean) => {
    const caps = liveCaps.get(hostId);
    return { ...(caps === undefined ? {} : { liveCapabilities: [...caps] }), live };
  };
  const list = (): PeerSummary[] => {
    const linked = host.db.peers();
    const out: PeerSummary[] = linked.map((p) => ({
      hostId: p.hostId,
      hostName: p.hostName,
      address: p.address,
      linked: true,
      reachable: isReachable(p),
      lastReachedAt: p.lastReachedAt,
      lastError: p.lastError,
      viaHostId: null,
      machine: host.peerBook.machineOf(p.hostId),
      clients: [...host.peerBook.clientsOf(p.hostId)],
      threads: [...host.peerBook.threadsOf(p.hostId)],
      update: host.peerBook.updateOf(p.hostId),
      access: network.accessOf(p.hostId),
      ...liveFieldsOf(
        p.hostId,
        isReachable(p) &&
          network.accessOf(p.hostId) === "full" &&
          !network.isRemoved("host", p.hostId) &&
          liveCapable(liveCaps.get(p.hostId)),
      ),
    }));
    for (const p of host.peerBook.discovered)
      if (p.hostId !== host.environmentId && !linked.some((peer) => peer.hostId === p.hostId))
        out.push({
          ...p,
          linked: false,
          lastReachedAt: null,
          lastError: null,
          machine: host.peerBook.machineOf(p.hostId),
          clients: [...host.peerBook.clientsOf(p.hostId)],
          threads: [...host.peerBook.threadsOf(p.hostId)],
          update: host.peerBook.updateOf(p.hostId),
          access: network.accessOf(p.hostId),
          // Only a direct link is proxied to (single-hop), so a discovered host is never live from here.
          ...liveFieldsOf(p.hostId, false),
        });
    // One that joined without a way back, or was replaced at its address, is a member all the same: shown, to be removed.
    if (network.own() === "full")
      for (const member of network.members())
        if (member.kind === "host" && !member.removed && member.id !== host.environmentId && !out.some((peer) => peer.hostId === member.id))
          out.push({
            hostId: member.id,
            hostName: member.name,
            address: "",
            linked: false,
            reachable: false,
            lastReachedAt: null,
            lastError: null,
            viaHostId: null,
            machine: host.peerBook.machineOf(member.id),
            clients: [],
            threads: [],
            update: null,
            access: member.access,
          });
    return out.sort(
      (a, b) => Number(b.linked) - Number(a.linked) || (a.hostName < b.hostName ? -1 : a.hostName > b.hostName ? 1 : 0),
    );
  };
  const publish = () => host.events.publish({ type: "peers", peers: list(), access: network.own() });
  const peerSummary = (peer: StoredPeer): PeerSummary =>
    list().find((summary) => summary.hostId === peer.hostId) ?? {
      hostId: peer.hostId,
      hostName: peer.hostName,
      address: peer.address,
      linked: true,
      reachable: isReachable(peer),
      lastReachedAt: peer.lastReachedAt,
      lastError: peer.lastError,
      viaHostId: null,
      machine: host.peerBook.machineOf(peer.hostId),
      clients: [...host.peerBook.clientsOf(peer.hostId)],
      threads: [...host.peerBook.threadsOf(peer.hostId)],
      update: host.peerBook.updateOf(peer.hostId),
      access: network.accessOf(peer.hostId),
      ...liveFieldsOf(
        peer.hostId,
        isReachable(peer) &&
          network.accessOf(peer.hostId) === "full" &&
          !network.isRemoved("host", peer.hostId) &&
          liveCapable(liveCaps.get(peer.hostId)),
      ),
    };
  const senderOf = (caller: Identity): string | null => {
    if (caller.device === null) return null;
    return (
      host.db.peers().find((p) => p.returnDeviceId === caller.device)?.hostId ?? host.db.hostOfDevice(caller.device)
    );
  };
  const isTrustedFull = (hostId: string): boolean => network.own() === "full" && network.trusts(hostId);
  /**
   * Where and how this host may proxy to `hostId`: a direct link to a trusted Full member, from a Full host itself.
   * The stored address is re-validated through `normalizePeerOrigin`, so a row written by anything else can never
   * aim a bearer token somewhere new.
   */
  const meshPeer = (hostId: string): { readonly address: string; readonly token: string } | null => {
    if (!isTrustedFull(hostId)) return null;
    const peer = host.db.peer(hostId);
    if (peer === null || peer.token === "") return null;
    let address: string;
    try {
      address = Effect.runSync(normalizePeerOrigin(peer.address));
    } catch {
      return null;
    }
    return { address, token: peer.token };
  };
  /** Records what a sync said of a host's live capabilities. Whether it changed. */
  const recordLiveCaps = (hostId: string, caps: readonly string[] | undefined): boolean => {
    if (caps === undefined || caps.length === 0) return false;
    const sorted = [...new Set(caps)].sort();
    const before = liveCaps.get(hostId);
    if (before !== undefined && before.length === sorted.length && before.every((cap, at) => cap === sorted[at])) return false;
    liveCaps.set(hostId, sorted);
    return true;
  };
  const replaceReturn = (id: string, device: string) => {
    const old = host.db.peer(id)?.returnDeviceId;
    if (old != null && old !== device) host.db.revokeDevice(old);
  };
  const peerWaiters = new Map<string, Set<() => void>>();
  const store = (peer: StoredPeer) => {
    for (const old of host.db.peers())
      if (old.hostId !== peer.hostId && old.address === peer.address) {
        if (old.returnDeviceId !== null) host.db.revokeDevice(old.returnDeviceId);
        host.db.removePeer(old.hostId);
        host.peerBook.forget(old.hostId);
      }
    host.db.upsertPeer(peer);
    const waiters = peerWaiters.get(peer.hostId);
    if (waiters !== undefined) {
      peerWaiters.delete(peer.hostId);
      for (const wake of waiters) wake();
    }
  };
  const waitForPeer = (id: string): Effect.Effect<void> =>
    Effect.callback((resume) => {
      const cleanup = () => {
        clearTimeout(timer);
        const set = peerWaiters.get(id);
        if (set !== undefined) {
          set.delete(wake);
          if (set.size === 0) peerWaiters.delete(id);
        }
      };
      const wake = () => {
        cleanup();
        resume(Effect.void);
      };
      // As long as the link that won may take to be checked: a request waits 6 s.
      const timer = setTimeout(wake, 10_000);
      let set = peerWaiters.get(id);
      if (set === undefined) {
        set = new Set();
        peerWaiters.set(id, set);
      }
      set.add(wake);
      return Effect.sync(cleanup);
    });
  const revokeWindows = (peer: StoredPeer): boolean => {
    const ids = host.db.devicesOfPeer(`m4code Desktop (${peer.hostName})`, peer.hostId);
    for (const id of ids) host.db.revokeDevice(id);
    return ids.length > 0;
  };
  const isLoopbackOrigin = (origin: string) => loopback(new URL(origin).hostname.replace(/^\[|\]$/g, ""));

  const announceJoined = (members: readonly NetworkMember[]): void => {
    for (const member of members) {
      if (member.kind === "host" && member.id === host.environmentId) continue;
      if (member.joinedAt <= 0 || now() - member.joinedAt > 3_600_000) continue;
      host.events.publish({ type: "memberJoined", member });
    }
  };
  const joinMember = (
    kind: NetworkMember["kind"],
    id: string,
    name: string,
    level: NetworkAccess,
    addedBy: string | null,
  ): NetworkMember => {
    if (kind === "host") host.auth.rememberLeft(null);
    const old = network.get(kind, id);
    const member = network.join(kind, id, name, level, addedBy);
    if (member.joinedAt !== old?.joinedAt) announceJoined([member]);
    return member;
  };

  const statusOf = (e: Failure): number | null => (e.cause instanceof PeerRefusal ? e.cause.status : null);
  /** The computer answered that it does not know this one (any more). */
  const forgotten = (e: Failure): boolean => [401, 410].includes(statusOf(e) ?? 0);

  const farewells = (): { id: string; address: string; token: string }[] =>
    host.db.settingsInScope(FAREWELLS).flatMap(([id, raw]) => {
      const to = d.attempt((value) => {
        const p = d.object(value);
        return { id, address: d.required(p, "address", d.string), token: d.required(p, "token", d.id) };
      }, raw);
      return to === null ? [] : [to];
    });
  const dropFarewells = (id?: string): void => {
    if (id === undefined) host.db.write("DELETE FROM settings_kv WHERE scope = ?1", FAREWELLS);
    else host.db.write("DELETE FROM settings_kv WHERE scope = ?1 AND path = ?2", FAREWELLS, id);
  };
  const leavingWord = new Set<string>();
  /**
   * Tells each removed computer so, until it heard it: it may have been off, and nobody lets it in to ask. First the
   * member list, on which it leaves by itself, then the route that a computer from before the list understands.
   */
  const sendFarewells: Effect.Effect<void> = Effect.suspend(() =>
    Effect.forEach(
      farewells(),
      ({ id, address, token }) => {
        const member = network.get("host", id);
        // It came back with a new code in the meantime.
        if (member?.removed !== true) return Effect.sync(() => dropFarewells(id));
        if (leavingWord.has(id)) return Effect.void;
        leavingWord.add(id);
        const news = { protocolVersion: 2, fromEnvironmentId: host.environmentId, fromHostName: host.hostName, network: [member] };
        const answered = (e: Failure) => (statusOf(e) !== null && !forgotten(e) ? Effect.void : Effect.fail(e));
        return post(address, "/sync/v2", token, news).pipe(
          Effect.catch(answered),
          Effect.andThen(post(address, "/peer-unlink", token, { environmentId: host.environmentId, network: true })),
          Effect.catch((e) => (statusOf(e) !== null ? Effect.void : Effect.fail(e))),
          Effect.andThen(Effect.sync(() => dropFarewells(id))),
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => leavingWord.delete(id))),
        );
      },
      { concurrency: "unbounded", discard: true },
    ),
  );

  /** Counts the times this computer left, which empties the list a pairing under way would look for changes in. */
  let departures = 0;
  const leave = (): void => {
    departures++;
    host.auth.closeCodes();
    // Those that still call here are told it left, rather than that they may not come in. Leaving again changes nothing.
    const given = host.db.hostTokenHashes();
    if (given.length > 0) host.auth.rememberLeft(given);
    dropFarewells();
    for (const peer of host.db.peers()) host.db.removePeer(peer.hostId);
    host.peerBook.clear();
    for (const device of host.db.devices()) host.db.revokeDevice(device.id);
    network.clear();
    blocked.clear();
    deadTokens.clear();
    liveCaps.clear();
    publish();
  };

  /** Keeps stored tokens, peers and windows in line with the member list. */
  const reconcile = (): { left: boolean; changed: boolean } => {
    const members = network.members();
    const nowBlocked = members.filter(isBlocked).map(blockedKey);
    if (nowBlocked.some((key) => !blocked.has(key))) host.auth.closeCodes();
    blocked.clear();
    for (const key of nowBlocked) blocked.add(key);
    if (network.isRemoved("host", host.environmentId)) {
      if (leavingFull) return { left: false, changed: false };
      leave();
      return { left: true, changed: true };
    }
    let changed = false;
    const stamp = now();
    for (const member of members) {
      if (member.kind === "host") {
        if (member.id !== host.environmentId && !member.removed && member.access === "controlled") {
          const before = host.db.devices().length;
          host.db.revokeHostDevices(member.id, stamp);
          if (host.db.devices().length !== before) changed = true;
        }
        if (member.removed) {
          const peer = host.db.peer(member.id);
          if (peer !== null) {
            changed = true;
            host.db.setSetting(FAREWELLS, member.id, { address: peer.address, token: peer.token });
            host.fork(sendFarewells);
            if (peer.returnDeviceId !== null) host.db.revokeDevice(peer.returnDeviceId);
            if (revokeWindows(peer)) changed = true;
            host.db.removePeer(member.id);
            deadTokens.delete(member.id);
          }
          if (host.peerBook.forget(member.id)) changed = true;
        }
      }
      const until = network.voidedAt(member.kind, member.id) ?? (member.removed ? stamp : null);
      if (until !== null) {
        if (member.kind === "host") host.db.revokeHostDevices(member.id, until);
        else host.db.revokeClientDevices(member.id, until);
      }
    }
    for (const peer of host.db.peers()) {
      if (network.isRemoved("host", peer.hostId) || network.accessOf(peer.hostId) !== "controlled") continue;
      if (host.peerBook.pruneVia(peer.hostId, new Set())) changed = true;
      const before = host.db.devices().length;
      host.db.revokeHostDevices(peer.hostId, stamp);
      if (revokeWindows(peer)) changed = true;
      if (peer.returnDeviceId !== null) {
        host.db.revokeDevice(peer.returnDeviceId);
        host.db.upsertPeer({ ...peer, returnDeviceId: null });
        changed = true;
      }
      if (host.db.devices().length !== before) changed = true;
    }
    if (network.own() === "controlled" && !loweringSelf) {
      for (const peer of host.db.peers()) {
        host.db.removePeer(peer.hostId);
        changed = true;
      }
      if (host.peerBook.clear()) changed = true;
    }
    return { left: false, changed };
  };

  const apply = (
    incoming: SyncPayload,
    reachableBecame = false,
  ): Effect.Effect<{ changed: boolean; senderThreadsChanged: boolean }> =>
    Effect.gen(function* () {
      const sender = incoming.fromEnvironmentId;
      let peersChanged = false;
      let senderThreadsChanged = false;
      let networkChanged = false;
      let changed = false;
      const hasSender = sender !== "" && sender !== host.environmentId;
      let joined: NetworkMember[] = [];
      if (hasSender && network.trusts(sender)) {
        // The member list is merged before anything else, so a removal or downgrade in it governs this whole payload.
        const merged = network.merge(incoming.network, sender);
        joined = merged.joined;
        networkChanged = merged.changed.length > 0;
        const rec = reconcile();
        if (rec.left) return { changed: false, senderThreadsChanged: false };
        if (rec.changed) peersChanged = true;
      }
      announceJoined(joined);
      const senderControlled = hasSender && network.accessOf(sender) === "controlled";
      const senderRemoved = hasSender && network.isRemoved("host", sender);
      // A controlled host keeps no peer book: recording its controller there would only be cleared on the next sync.
      const selfControlled = network.own() === "controlled";
      if (hasSender && !senderRemoved && !selfControlled) {
        const peer = host.db.peer(sender);
        if (peer !== null) {
          const candidate =
            incoming.fromAddress === null
              ? null
              : yield* normalizePeerOrigin(incoming.fromAddress).pipe(Effect.orElseSucceed(() => null));
          const current = host.db.peer(sender);
          if (current !== null) {
            // Never let sync replace a routable peer address with a loopback one.
            const address =
              candidate !== null && (!isLoopbackOrigin(candidate) || isLoopbackOrigin(current.address)) ? candidate : null;
            const updated = host.db.updatePeerStatus(
              { ...current, hostName: incoming.fromHostName || current.hostName, lastReachedAt: now(), lastError: null },
              address,
            );
            peersChanged ||=
              updated &&
              (current.lastReachedAt === null ||
                current.lastError !== null ||
                (address !== null && address !== current.address) ||
                (incoming.fromHostName !== "" && incoming.fromHostName !== current.hostName));
          }
        }
        // A controlled peer may only speak about itself: its name, address, machine, update, own devices and threads.
        peersChanged = host.peerBook.recordMachine(sender, incoming.fromMachine) || peersChanged;
        peersChanged = recordLiveCaps(sender, incoming.liveCapabilities) || peersChanged;
        const own = reported({ devices: incoming.devices, threads: incoming.threads, update: incoming.fromUpdate ?? null });
        peersChanged = host.peerBook.recordClients(sender, own.devices) || peersChanged;
        peersChanged = host.peerBook.recordUpdate(sender, own.update) || peersChanged;
        senderThreadsChanged = host.peerBook.recordThreads(sender, own.threads);
        peersChanged = senderThreadsChanged || peersChanged;
        if (!senderControlled) {
          const named = new Set<string>();
          for (const p of incoming.peers) {
            if (p.hostId === "" || p.hostId === host.environmentId || host.db.peer(p.hostId) !== null) continue;
            if (network.isRemoved("host", p.hostId)) continue;
            const address = yield* normalizePeerOrigin(p.address).pipe(Effect.orElseSucceed(() => null));
            if (address === null) continue;
            named.add(p.hostId);
            peersChanged = host.peerBook.recordMachine(p.hostId, p.machine) || peersChanged;
            peersChanged = recordLiveCaps(p.hostId, p.liveCapabilities) || peersChanged;
            const its = reported({ devices: p.clients, threads: p.threads, update: p.update ?? null });
            if (p.reachable || its.devices.length > 0)
              peersChanged = host.peerBook.recordClients(p.hostId, its.devices) || peersChanged;
            peersChanged = host.peerBook.recordThreads(p.hostId, its.threads) || peersChanged;
            peersChanged = host.peerBook.recordUpdate(p.hostId, its.update) || peersChanged;
            peersChanged =
              host.peerBook.recordDiscovered({
                hostId: p.hostId,
                hostName: p.hostName,
                address,
                viaHostId: sender,
                reachable: p.reachable,
              }) || peersChanged;
          }
          peersChanged = host.peerBook.pruneVia(sender, named) || peersChanged;
        }
      }
      if (sender !== "" && !senderControlled && !senderRemoved) changed = yield* shared.apply(incoming);
      if (peersChanged || networkChanged || reachableBecame) publish();
      if (changed || networkChanged) host.fork(push(sender));
      scheduleMesh();
      return { changed, senderThreadsChanged };
    });

  const syncPeer = (id: string): Effect.Effect<void, Failure> =>
    syncLock(id).withPermit(
      Effect.suspend(() =>
        Effect.gen(function* () {
          const peer = host.db.peer(id);
          if (peer === null) return yield* failure("Peer not found.");
          const trimmed = network.accessOf(id) === "controlled";
          const reply = yield* post(peer.address, "/sync/v2", peer.token, buildPayload(trimmed)).pipe(
            Effect.flatMap((raw) => decode(raw, decodeSync)),
            Effect.tapError((e) =>
              Effect.sync(() => {
                const before = host.db.peer(id);
                if (before === null) return;
                const kept = host.db.updatePeerStatus({ ...peer, lastError: e.message }, null);
                // Only the transition from reachable to unreachable is news; a desktop that stays away gives
                // potentially different socket words (ECONNRESET mid-shutdown, ECONNREFUSED after) every sweep.
                if (kept && before.lastError === null) publish();
                if (network.isRemoved("host", id)) return;
                if (statusOf(e) === 410) {
                  // It left while this computer could not hear it.
                  network.remove("host", id, peer.hostName);
                  if (!reconcile().left) publish();
                  schedulePush();
                } else if (statusOf(e) === 401) {
                  deadTokens.set(id, peer.token);
                  scheduleMesh();
                }
              }),
            ),
          );
          const before = host.db.peer(id);
          const nowReached = now();
          if (
            !host.db.updatePeerStatus(
              { ...peer, hostName: reply.fromHostName || peer.hostName, lastReachedAt: nowReached, lastError: null },
              null,
            )
          )
            return yield* failure("The peer link changed during sync.");
          deadTokens.delete(id);
          const becameReachable = before !== null && !isReachable(before);
          yield* apply({ ...reply, fromEnvironmentId: id }, becameReachable);
          const current = host.db.peer(id);
          if (current !== null) needs.pullReplicas?.(current);
        }),
      ),
    );

  const push = (exclude: string | null): Effect.Effect<void> =>
    Effect.suspend(() =>
      Effect.forEach(
        host.db.peers().filter((p) => p.hostId !== exclude),
        (p) => syncPeer(p.hostId).pipe(Effect.ignore, Effect.catchDefect(() => Effect.void)),
        { concurrency: "unbounded", discard: true },
      ),
    );
  const schedulePush = () => {
    if (host.db.peers().length === 0) return;
    if (started) Queue.offerUnsafe(wake, undefined);
    else host.fork(push(null));
  };
  const ownInvite = (asker: string | null): Effect.Effect<PeerInvite, RpcError> =>
    Effect.suspend(() => {
      const address = host.network.address();
      if (address === null) return refuse("failed", "This host has no reachable address yet.");
      const code = host.auth.openInvite(asker);
      if (code === null) return refuse("failed", "Too many pairing codes are already open.");
      return Effect.succeed({ hostId: host.environmentId, hostName: host.hostName, address, ...code });
    });
  const replyAccess = d.variant<NetworkAccess>(["full", "controlled"]);
  const decodeInviteAnswer = (raw: unknown, fallbackAddress: string): Effect.Effect<PeerInvite, RpcError> =>
    decode(raw, (raw) => {
      const p = d.object(raw);
      return {
        hostId: d.required(p, "hostId", d.string),
        hostName: d.required(p, "hostName", d.label),
        address: d.required(p, "address", d.string) || fallbackAddress,
        code: d.required(p, "code", d.string),
        expiresAt: d.required(p, "expiresAt", d.i64),
      };
    }).pipe(
      Effect.mapError((e) => refuse("failed", e.message)),
      Effect.flatMap((answer) =>
        normalizePeerOrigin(answer.address).pipe(
          Effect.map((address) => ({ ...answer, address })),
          Effect.mapError((e) => refuse("failed", e.message)),
        ),
      ),
    );

  const inviteAt = (id: string, hops: number, own: boolean): Effect.Effect<PeerInvite, RpcError> =>
    Effect.gen(function* () {
      if (hops >= 3) return yield* refuse("failed", "Peer invite exceeded maximum hop limit.");
      if (id === host.environmentId) return yield* ownInvite(null);
      const direct = host.db.peer(id);
      const viaId = host.peerBook.discovered.find((p) => p.hostId === id)?.viaHostId;
      const via = direct ?? (viaId === undefined ? null : host.db.peer(viaId));
      if (via === null) return yield* refuse("not_found", "No such peer host.");
      const raw = yield* post(
        via.address,
        direct === null ? "/peer-invite" : "/peer-code",
        via.token,
        direct === null ? { hostId: id, hops: hops + 1 } : { own },
      ).pipe(Effect.mapError((e) => refuse("failed", e.message)));
      return yield* decodeInviteAnswer(raw, via.address);
    });

  /** A fresh code for `id` from another reachable full member, never the dead direct token. */
  const alternateInvite = (id: string): Effect.Effect<PeerInvite, RpcError> =>
    Effect.gen(function* () {
      const viaId = host.peerBook.discovered.find((p) => p.hostId === id)?.viaHostId;
      const brokers = host
        .db.peers()
        .filter(
          (peer) =>
            peer.hostId !== id &&
            peer.hostId !== host.environmentId &&
            peer.lastError === null &&
            network.accessOf(peer.hostId) === "full" &&
            !network.isRemoved("host", peer.hostId) &&
            deadTokens.get(peer.hostId) !== peer.token,
        )
        .sort(
          (a, b) =>
            Number(b.hostId === viaId) - Number(a.hostId === viaId) ||
            Number(isReachable(b)) - Number(isReachable(a)),
        );
      let why = "No other reachable full computer can invite it.";
      for (const broker of brokers) {
        const answer = yield* Effect.result(
          post(broker.address, "/peer-invite", broker.token, { hostId: id, hops: 1 }).pipe(
            Effect.flatMap((raw) => decodeInviteAnswer(raw, broker.address)),
            Effect.mapError((e) => refuse("failed", e.message)),
          ),
        );
        if (answer._tag === "Success") return answer.success;
        why = answer.failure.message;
      }
      return yield* refuse("failed", why);
    });

  const parseHost = (
    raw: unknown,
  ): { environmentId: string; hostName: string; gives: NetworkAccess; linked: boolean; stamp: number | null } | null => {
    if (raw === null || raw === undefined) return null;
    return d.attempt((value) => {
      const p = d.object(value);
      return {
        environmentId: d.required(p, "environmentId", d.id),
        hostName: d.required(p, "hostName", d.label),
        gives: d.optional(p, "gives", replyAccess, "full"),
        linked: d.optional(p, "linked", d.boolean, false),
        stamp: d.maybe(p, "stamp", d.i64),
      };
    }, raw);
  };
  const parsePeer = (raw: unknown): { environmentId: string; hostName: string; address: string; token: string } | null => {
    if (raw === null || raw === undefined) return null;
    return d.attempt((value) => {
      const p = d.object(value);
      return {
        environmentId: d.required(p, "environmentId", d.id),
        hostName: d.required(p, "hostName", d.label),
        address: d.required(p, "address", d.string),
        token: d.required(p, "token", d.id),
      };
    }, raw);
  };
  const probe = (address: string, token: string) =>
    post(address, "/sync/v2", token, { protocolVersion: 2, fromEnvironmentId: "", fromHostName: "" }).pipe(
      Effect.flatMap((raw) => decode(raw, decodeSync)),
    );

  /** Whether this id is a full computer's already. Who it is, a computer only says itself, so one that is added as
   * controlled must never do so in the name of one that is not. */
  const isFullMember = (id: string): boolean => network.trusts(id) && (network.get("host", id) !== null || host.db.peer(id) !== null);

  type HostInfo = NonNullable<ReturnType<typeof parseHost>>;
  type PeerInfo = NonNullable<ReturnType<typeof parsePeer>>;
  const pairedBody = (
    pairing: Paired,
    hostInfo: HostInfo | null,
    peerInfo: PeerInfo | null,
    id: string,
    name: string,
    access: NetworkAccess,
    manual: boolean,
  ): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      const deviceId = pairing.deviceId ?? null;
      if (id !== "" && id === host.environmentId) {
        if (deviceId !== null) host.db.revokeDevice(deviceId);
        return null;
      }
      const startEntry = id === "" ? null : network.get("host", id);
      const startRemoved = startEntry?.removed ?? false;
      const refute = (words: string): string => {
        if (deviceId !== null) host.db.revokeDevice(deviceId);
        return words;
      };
      if (id !== "" && !manual && (startRemoved || startEntry?.access === "controlled"))
        return refute(startRemoved ? REMOVED_REFUSAL : CONTROLLED_ONLY);
      if (
        id !== "" &&
        (hostInfo?.gives ?? "full") === "controlled" &&
        network.own() === "full" &&
        host.db.peers().some((peer) => peer.hostId !== id)
      ) {
        return refute(
          `${host.hostName} already belongs to a network with other computers. Remove it there first, or give it Full access.`,
        );
      }
      const joinedUnder = departures;
      const stillBlocked = (): string | null => {
        if (id === "") return null;
        if (departures !== joinedUnder) return LEFT_MEANWHILE;
        const current = network.get("host", id);
        if (current === null) return null;
        if (current.removed) {
          if (!manual || !startRemoved || current.updatedAt !== startEntry?.updatedAt) return REMOVED_REFUSAL;
        }
        // A hand-typed full code raises a computer that was controlled before, never one lowered since the code was used.
        if (access === "full" && current.access === "controlled" && (!manual || startEntry?.access !== "controlled" || current.updatedAt !== startEntry.updatedAt))
          return CONTROLLED_ONLY;
        if (access === "controlled" && !current.removed && current.access === "full" && startEntry?.access !== "full") return CHANGED_MEANWHILE;
        return null;
      };

      if (access === "controlled") {
        const usable =
          peerInfo !== null &&
          peerInfo.environmentId === id &&
          id !== "" &&
          peerInfo.token !== "" &&
          peerInfo.address.trim() !== "";
        if (!usable) return refute(CONTROLLED_PAIR);
        // It would refuse this answer itself, but only after it was entered in the list here.
        if (hostInfo?.linked === true) return refute(ALREADY_IN_NETWORK);
        const address = yield* normalizePeerOrigin(peerInfo.address).pipe(Effect.orElseSucceed(() => null));
        if (address === null) return refute(CONTROLLED_PAIR);
        const known = host.db.peer(id);
        const ownsExisting = known !== null && pairing.replaced !== null && known.returnDeviceId === pairing.replaced;
        // Only asking the real one could tell whether this is it, and there is no link here to ask it by.
        if (known === null && isFullMember(id)) return refute(alreadyFull(startEntry?.name ?? id));
        const probeAddress = known !== null && !ownsExisting ? known.address : address;
        const probed = yield* Effect.result(probe(probeAddress, peerInfo.token));
        if (probed._tag === "Failure" || probed.success.fromEnvironmentId !== id) {
          return refute("Could not verify that computer's link back. Check its address and try again.");
        }
        const blocked = stillBlocked();
        if (blocked !== null) return refute(blocked);
        const old = host.db.peer(id);
        if (old?.returnDeviceId) host.db.revokeDevice(old.returnDeviceId);
        if (deviceId !== null) host.db.setDeviceHost(deviceId, id);
        const hostName = name || probed.success.fromHostName || id;
        store({
          hostId: id,
          hostName,
          address,
          token: peerInfo.token,
          returnDeviceId: null,
          lastReachedAt: now(),
          lastError: null,
        });
        host.peerBook.recordMachine(id, probed.success.fromMachine);
        host.peerBook.removeDiscovered(id);
        if (manual) joinMember("host", id, hostName, access, null);
        reconcile();
        publish();
        host.fork(syncPeer(id).pipe(Effect.ignore, Effect.catchDefect(() => Effect.void)));
        return null;
      }

      // Full code: the caller is joined as full when the code was entered by hand. A bad backlink is never answered as a failure here.
      const backlink =
        peerInfo !== null && peerInfo.environmentId === id && id !== "" && peerInfo.token !== "" ? peerInfo : null;
      const linkAddress =
        backlink === null ? null : yield* normalizePeerOrigin(backlink.address).pipe(Effect.orElseSucceed(() => null));
      const known = id === "" ? null : host.db.peer(id);
      const ownsExisting = known !== null && pairing.replaced !== null && known.returnDeviceId === pairing.replaced;
      let probed: { fromHostName: string; fromMachine: SyncPayload["fromMachine"] } | null = null;
      if (backlink !== null && linkAddress !== null) {
        const probeAddress = known !== null && !ownsExisting ? known.address : linkAddress;
        const result = yield* Effect.result(probe(probeAddress, backlink.token));
        if (result._tag === "Success" && result.success.fromEnvironmentId === id) probed = result.success;
      }
      const blocked = stillBlocked();
      if (blocked !== null) return refute(blocked);
      if (id !== "") {
        // Never let an unverified caller claim the identity of a computer we already know or trust in the network.
        // A controlled computer accepting a non-manual introduction from a full member legitimately receives no backlink.
        const controlledIntro = !manual && backlink === null && network.own() === "controlled" && hostInfo?.gives === "controlled";
        if (
          probed === null &&
          (backlink !== null || (known !== null && !ownsExisting) || (known === null && isFullMember(id) && !controlledIntro))
        ) {
          return refute("Could not verify that computer's link back. Check its address and try again.");
        }
        const hostName = name || probed?.fromHostName || id;
        // Only one that gets Full access may say this computer is let in again, and only once its pairing stands.
        if (manual && hostInfo?.stamp != null) network.readmit(host.hostName, hostInfo.stamp);
        if (manual) joinMember("host", id, hostName, access, null);
        if (probed !== null && backlink !== null && linkAddress !== null) {
          if (deviceId !== null) {
            replaceReturn(id, deviceId);
            host.db.setDeviceHost(deviceId, id);
          }
          const old = host.db.peer(id);
          store({
            hostId: id,
            hostName,
            address: linkAddress,
            token: backlink.token,
            returnDeviceId: deviceId ?? old?.returnDeviceId ?? null,
            lastReachedAt: now(),
            lastError: null,
          });
          host.peerBook.recordMachine(id, probed.fromMachine);
          host.peerBook.removeDiscovered(id);
          reconcile();
          publish();
          host.fork(syncPeer(id).pipe(Effect.ignore, Effect.catchDefect(() => Effect.void)));
        } else {
          if (deviceId !== null) host.db.setDeviceHost(deviceId, id);
          if (pairing.replaced !== null && deviceId !== null) host.db.moveReturnDevice(pairing.replaced, deviceId);
          reconcile();
          publish();
        }
        return null;
      }
      // A phone or browser: nothing to link, only the replaced device mapping.
      if (pairing.replaced !== null && deviceId !== null) host.db.moveReturnDevice(pairing.replaced, deviceId);
      return null;
    }).pipe(
      Effect.catch(() => Effect.succeed(null)),
      Effect.catchDefect(() => Effect.succeed(null)),
    );

  const paired: PeerService["paired"] = (pairing) => {
    const access = pairing.access;
    const manual = pairing.manual;
    const hostInfo = parseHost(pairing.host);
    const peerInfo = parsePeer(pairing.peer);
    const id = hostInfo?.environmentId || peerInfo?.environmentId || "";
    const name = hostInfo?.hostName || peerInfo?.hostName || id;
    const run = () => pairedBody(pairing, hostInfo, peerInfo, id, name, access, manual);
    if (id === "" || id === host.environmentId) return run();
    if (linking.has(id)) {
      if (host.environmentId < id) {
        if (pairing.deviceId !== null) host.db.revokeDevice(pairing.deviceId);
        return Effect.succeed(LINKING_AT_ONCE);
      }
      return run();
    }
    return linkLock(id).withPermit(run());
  };

  interface LinkOptions {
    readonly mesh?: boolean;
    readonly targetId?: string;
  }
  const runLink = (
    rawAddress: string,
    rawCode: string,
    access: NetworkAccess,
    options: LinkOptions = {},
  ): Effect.Effect<PeerSummary, RpcError> =>
    Effect.gen(function* () {
      const meshLink = options.mesh === true;
      if (network.own() === "controlled") return yield* refuse("forbidden", CONTROLLED_ONLY);
      const address = yield* normalizePeerOrigin(rawAddress);
      const code = rawCode.replace(/[^0-9]/g, "");
      if (code.length !== 6) return yield* refuse("bad_request", "Enter the 6-digit pairing code.");
      const initialTokens = new Set(host.db.peers().map((peer) => peer.token));
      const descriptor = yield* http.request("GET", `${address}/.well-known/m4code/host`, null, null).pipe(
        Effect.flatMap((raw) =>
          decode(raw, (raw) => {
            const p = d.object(raw);
            return {
              environmentId: d.required(p, "environmentId", d.id),
              hostName: d.required(p, "hostName", d.label),
              protocolVersion: d.required(p, "protocolVersion", d.u32),
              machine: describedMachine(p),
            };
          }),
        ),
        Effect.mapError((e) => refuse("failed", e.message)),
      );
      if (descriptor.protocolVersion !== 2)
        return yield* refuse("bad_request", "Update m4code on both machines before linking them.");
      if (descriptor.environmentId === host.environmentId)
        return yield* refuse("bad_request", "That address belongs to this machine.");
      if (meshLink && options.targetId !== undefined && descriptor.environmentId !== options.targetId)
        return yield* refuse("failed", "The peer answered with another identity.");
      const id = descriptor.environmentId;
      if (id === host.environmentId) return yield* refuse("bad_request", "That address belongs to this machine.");
      let minted: { deviceId: string; token: string } | null = null;
      let kept = false;
      const dropMinted = () => {
        if (minted !== null && !kept) host.db.revokeDevice(minted.deviceId);
        minted = null;
      };
      const body: Effect.Effect<PeerSummary, RpcError> = Effect.gen(function* () {
        const startEntry = network.get("host", id);
        const startUpdated = startEntry?.updatedAt ?? null;
        const startRemoved = startEntry?.removed ?? false;
        if (meshLink && startRemoved) return yield* refuse("failed", "That computer was removed from the network.");
        if (meshLink && startEntry !== null && startEntry.access !== access)
          return yield* refuse("failed", "That computer's access changed while linking.");
        if (access === "controlled" && isFullMember(id))
          return yield* refuse("forbidden", alreadyFull(startEntry?.name ?? descriptor.hostName));
        const validReturn = (peer: StoredPeer): boolean =>
          peer.returnDeviceId !== null && host.db.devices().some((device) => device.id === peer.returnDeviceId);
        const already = host.db.peer(id);
        if (
          meshLink &&
          already !== null &&
          network.accessOf(id) === "full" &&
          validReturn(already) &&
          deadTokens.get(id) !== already.token
        ) {
          return peerSummary(already);
        }
        const before = host.db.peer(id);
        const linkedUnder = departures;
        const aborted = (): boolean => {
          if (departures !== linkedUnder) return true;
          if (network.own() === "controlled") return true;
          const current = network.get("host", id);
          if (current?.removed && (meshLink || !startRemoved || current.updatedAt !== startUpdated)) return true;
          if ((current?.access ?? "full") !== (startEntry?.access ?? "full")) return true;
          return false;
        };
        if (aborted()) return yield* refuse("forbidden", CHANGED_MEANWHILE);

        const ownAddress = host.network.address();
        const canReturn = ownAddress !== null && (isLoopbackOrigin(address) || !isLoopbackOrigin(ownAddress));
        // A controlled peer is never handed a token that calls back into this host.
        if (access === "full" && canReturn) {
          minted = host.auth.mintDevice(`Peer · ${descriptor.hostName}`);
          host.db.setDeviceHost(minted.deviceId, id);
        }
        const request = {
          code,
          name: `Peer · ${host.hostName}`,
          // Its token goes only where it was used before: whatever answers elsewhere just says that it is this computer.
          replaces: before?.address === address ? before.token : null,
          host: { environmentId: host.environmentId, hostName: host.hostName, gives: access, linked: host.db.peers().some((peer) => peer.hostId !== id),
            // Past the removal, so that others who still have to tell it of that one come too late.
            ...(startEntry?.removed === true && !meshLink ? { stamp: startEntry.updatedAt + 1 } : {}) },
          ...(minted === null
            ? {}
            : {
                peer: {
                  environmentId: host.environmentId,
                  hostName: host.hostName,
                  address: ownAddress,
                  token: minted.token,
                },
              }),
        };
        const posted = yield* Effect.result(post(address, "/pair", null, request));
        if (posted._tag === "Failure") {
          dropMinted();
          // A concurrent link that won while ours was refused left a peer row: that is our success too.
          const usable = (): StoredPeer | null => {
            const current = host.db.peer(id);
            return current !== null && current.token !== "" && !initialTokens.has(current.token) ? current : null;
          };
          let current = usable();
          if (
            current === null &&
            statusOf(posted.failure) === 409 &&
            host.environmentId > id
          ) {
            // The larger host's own request was refused over there; its paired side is still linking this way.
            yield* waitForPeer(id);
            current = usable();
          }
          if (current !== null) {
            // What the link that won, or the owner, said of it since is newer than what this one was asked for.
            const entry = network.get("host", id);
            const decided = entry !== null && entry.updatedAt !== startUpdated;
            if (departures !== linkedUnder || network.own() === "controlled" || (decided && (entry.removed || entry.access !== access)))
              return yield* refuse("forbidden", CHANGED_MEANWHILE);
            if (!meshLink) joinMember("host", id, current.hostName || descriptor.hostName, access, host.hostName);
            if (access === "controlled") {
              if (current.returnDeviceId !== null) host.db.revokeDevice(current.returnDeviceId);
              revokeWindows(current);
              host.db.revokeHostDevices(id, now());
              host.db.upsertPeer({ ...current, returnDeviceId: null });
            }
            const rec = reconcile();
            if (rec.left) return yield* refuse("failed", "This computer left the network.");
            publish();
            host.fork(push(null));
            const updated = host.db.peer(id);
            if (updated === null) return yield* refuse("failed", "The peer link changed during linking.");
            return peerSummary(updated);
          }
          return yield* refuse("forbidden", posted.failure.message);
        }
        const reply = yield* decode(posted.success, (raw) => {
          const p = d.object(raw);
          return {
            token: d.required(p, "token", d.id),
            hostName: d.maybe(p, "hostName", d.label),
            environmentId: d.maybe(p, "environmentId", d.id),
            access: d.optional(p, "access", replyAccess, "full"),
            stamp: d.maybe(p, "stamp", d.i64),
          };
        }).pipe(
          Effect.mapError((e) => {
            dropMinted();
            return refuse("failed", e.message);
          }),
        );
        if (reply.environmentId !== null && reply.environmentId !== id) {
          dropMinted();
          return yield* refuse("forbidden", "The peer identity changed during pairing.");
        }
        if (aborted()) {
          dropMinted();
          return yield* refuse("forbidden", CHANGED_MEANWHILE);
        }
        if (reply.access === "controlled") {
          if (host.db.peers().some((peer) => peer.hostId !== id)) {
            dropMinted();
            return yield* refuse("forbidden", ALREADY_IN_NETWORK);
          }
          // Without a token given to the other side it cannot control this host; such a reply is a lie.
          if (minted === null) return yield* refuse("failed", "The peer gave no way to control this computer.");
          kept = true;
          if (reply.stamp !== null) network.readmit(host.hostName, reply.stamp);
          // This host entered a controlled code: it keeps the minted device for the other to control it and holds no peer.
          host.db.setDeviceHost(minted.deviceId, id);
          host.auth.rememberLeft(null);
          network.setAccess(host.environmentId, host.hostName, "controlled");
          reconcile();
          publish();
          const hostName = reply.hostName ?? descriptor.hostName;
          return {
            hostId: id,
            hostName,
            address,
            linked: false,
            reachable: true,
            lastReachedAt: now(),
            lastError: null,
            viaHostId: null,
            machine: descriptor.machine,
            clients: [],
            threads: [],
            update: null,
            access: network.accessOf(id),
          };
        }
        if (reply.token === "") {
          dropMinted();
          return yield* refuse("failed", "The peer gave no access.");
        }
        const hostName = reply.hostName ?? descriptor.hostName;
        kept = true;
        if (!meshLink && access === "full" && reply.stamp !== null) network.readmit(host.hostName, reply.stamp);
        if (minted !== null) host.db.setDeviceHost(minted.deviceId, id);
        if (!meshLink) joinMember("host", id, hostName, access, host.hostName);
        let returnDeviceId: string | null = null;
        if (access === "full") {
          if (minted !== null) {
            replaceReturn(id, minted.deviceId);
            returnDeviceId = minted.deviceId;
          } else {
            returnDeviceId = before?.returnDeviceId ?? null;
          }
        } else {
          if (before?.returnDeviceId) host.db.revokeDevice(before.returnDeviceId);
          if (before !== null) revokeWindows(before);
          host.db.revokeHostDevices(id, now());
          returnDeviceId = null;
        }
        store({
          hostId: id,
          hostName,
          address,
          token: reply.token,
          returnDeviceId,
          lastReachedAt: now(),
          lastError: null,
        });
        host.peerBook.recordMachine(id, descriptor.machine);
        host.peerBook.removeDiscovered(id);
        reconcile();
        publish();
        yield* syncPeer(id).pipe(Effect.ignore);
        if (host.db.peers().some((peer) => peer.hostId !== id)) host.fork(push(id));
        const marked = host.db.peer(id);
        // That sync can bring news that ends the link again.
        if (marked === null) return yield* refuse("failed", CHANGED_MEANWHILE);
        return peerSummary(marked);
      });
      // Marked only while it holds the lock, so a second link that waits for it is not taken for done with the first.
      return yield* linkLock(id).withPermit(
        Effect.suspend(() => {
          linking.add(id);
          return body;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              linking.delete(id);
              // An interrupted link leaves no token behind either.
              dropMinted();
            }),
          ),
        ),
      );
    });

  const link: PeerCalls["link"] = (address, code, access) => runLink(address, code, access);
  mesh = createMesh({
    host,
    network,
    now,
    inviteAt,
    alternateInvite,
    isDead: (id, token) => deadTokens.get(id) === token,
    link: (address, code, access, options) =>
      runLink(address, code, access, { mesh: true, targetId: options.targetId }),
  });

  const unlink: PeerCalls["unlink"] = (id) =>
    Effect.gen(function* () {
      if (network.own() === "controlled" && id !== host.environmentId)
        return yield* refuse("forbidden", "This computer is Controlled only. Remove devices from one with Full access.");
      if (id === host.environmentId) {
        if (network.own() === "controlled") {
          leave();
          return;
        }
        // A full host tells the others it left before it forgets how to reach them.
        network.remove("host", host.environmentId, host.hostName);
        leavingFull = true;
        yield* push(null).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              leavingFull = false;
            }),
          ),
        );
        leave();
        return;
      }
      const member = network.get("host", id);
      const peer = host.db.peer(id);
      const name = member?.name ?? peer?.hostName ?? id;
      network.remove("host", id, name);
      const rec = reconcile();
      if (rec.left) return;
      publish();
      host.fork(push(null));
    });

  const setAccess: PeerCalls["setAccess"] = (hostId, access) =>
    Effect.gen(function* () {
      if (network.own() === "controlled")
        return yield* refuse("forbidden", "This computer is Controlled only. Change access from one with Full access.");
      if (hostId === host.environmentId && access === "full") return;
      const member = network.get("host", hostId);
      const peer = host.db.peer(hostId);
      const name = member?.name ?? peer?.hostName ?? hostId;
      network.setAccess(hostId, name, access);
      if (hostId === host.environmentId) {
        // Tell the others before dropping the rows that reach them, just as leaving this host does.
        loweringSelf = true;
        yield* push(null).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              loweringSelf = false;
            }),
          ),
        );
        const rec = reconcile();
        if (!rec.left) publish();
        return;
      }
      const rec = reconcile();
      if (rec.left) return;
      publish();
      host.fork(push(null));
    });

  const clientJoined = (clientId: string, name: string): void => {
    if (clientId === "") return;
    joinMember("client", clientId, name || clientId, "full", null);
    const rec = reconcile();
    if (rec.left) return;
    if (rec.changed) publish();
    if (network.own() === "full") host.fork(push(null).pipe(Effect.ignore));
  };
  const clientRemoved = (clientId: string): boolean => network.isRemoved("client", clientId);
  const removeClient = (clientId: string, name: string): void => {
    if (clientId === "") return;
    network.remove("client", clientId, name || clientId);
    const rec = reconcile();
    if (rec.left) return;
    publish();
    if (network.own() === "full") host.fork(push(null).pipe(Effect.ignore));
  };

  const updatePeer = (
    hostId: string,
    action: UpdateCommand,
    options?: UpdateOptions,
  ): Effect.Effect<UpdateState, RpcError> =>
    Effect.gen(function* () {
      const peer = host.db.peer(hostId);
      if (peer === null) {
        const discovered = host.peerBook.discovered.find((p) => p.hostId === hostId);
        if (discovered !== undefined)
          return yield* refuse("not_found", `${discovered.hostName} is discovered through another host; link to it directly to update it.`);
        return yield* refuse("not_found", "No such peer host.");
      }
      // Coding-agent actions need the v2 route; an older host answers it 404, which must never fall back to the
      // legacy route — that would run an app action the caller never asked for.
      const scoped = options?.harness !== undefined || (options?.target !== undefined && options.target !== "app");
      const route = scoped ? "/peer-update/v2" : "/peer-update";
      const patienceMs = action === "check" ? 125_000 : 35_000;
      const raw = yield* http
        .request("POST", `${peer.address}${route}`, peer.token, {
          action,
          ...(options?.harness !== undefined ? { harness: options.harness } : {}),
          ...(options?.target !== undefined ? { target: options.target } : {}),
        }, patienceMs)
        .pipe(
          Effect.mapError((e) =>
            scoped && e.cause instanceof PeerRefusal && e.cause.status === 404
              ? refuse("unsupported", `Update m4code on ${peer.hostName} to manage coding-agent updates remotely.`)
              : refuse("failed", e.message),
          ),
        );
      const reply = yield* decode(raw, (raw) => {
        const p = d.object(raw);
        const ok = d.required(p, "ok", d.boolean);
        if (ok) return { ok: true as const, state: d.required(p, "state", updateState) };
        return { ok: false as const, error: d.optional(p, "error", d.string, "The peer refused the update.") };
      }).pipe(Effect.mapError((e) => refuse("failed", e.message)));
      if (!reply.ok) return yield* refuse("failed", reply.error);
      // The peer may have been unlinked while the request was in flight: do not revive its recorded state.
      if (host.db.peer(hostId) !== null) {
        host.peerBook.recordUpdate(peer.hostId, reported({ devices: [], threads: [], update: reply.state }).update);
        publish();
      }
      return reply.state;
    });
  /** A computer this one is just linking to: it was given a token, but until the link stands that only proves itself. */
  const onlyLinking = (sender: string | null): boolean =>
    sender !== null && linking.has(sender) && (host.db.peer(sender) === null || !network.trusts(sender));
  const refusal: PeerService["refusal"] = (path, caller) => {
    if (!caller.scopes.includes("orchestrate"))
      return { status: 403, body: { error: "This device lacks orchestrate permission." } };
    if (caller.device === null) return null;
    const sender = senderOf(caller);
    if (sender === null) return { status: 403, body: { error: "This device is not a linked computer." } };
    if (onlyLinking(sender))
      return path === "/sync" || path === "/sync/v2" ? null : { status: 403, body: { error: "These computers are still linking." } };
    if (network.trusts(sender)) return null;
    const why = network.accessOf(sender) === "controlled" ? "This computer is Controlled only." : "This computer is no longer in the network.";
    return { status: 403, body: { error: why } };
  };
  const peer: PeerService["peer"] = (path, caller, body) =>
    Effect.gen(function* () {
      const refused = refusal(path, caller);
      if (refused !== null) return refused;
      const sender = senderOf(caller);
      if (path === "/sync" || path === "/sync/v2") {
        // Who it is and no more: neither sessions nor devices go out, and nothing it says is taken in.
        if (onlyLinking(sender)) return { status: 200, body: buildPayload(true) };
        const decoded = yield* decode(body, decodeSync).pipe(Effect.mapError((e) => refuse("bad_request", e.message)));
        const { senderThreadsChanged } = yield* apply({ ...decoded, fromEnvironmentId: sender ?? "" });
        // Pull updated session replicas right away instead of waiting for our own 15 s peer sweep.
        if (sender !== null && senderThreadsChanged) {
          const storedPeer = host.db.peer(sender);
          if (storedPeer !== null) needs.pullReplicas?.(storedPeer);
        }
        // One that this very sync, or the owner meanwhile, lowered or removed hears that and no more.
        return { status: 200, body: buildPayload(sender !== null && (senderOf(caller) !== sender || !network.trusts(sender))) };
      }
      if (path === "/peer-unlink") {
        const id = text(at(body, "environmentId"));
        if (id === null) return yield* refuse("bad_request", "Missing environmentId.");
        const existing = host.db.peer(id);
        const allowed = existing !== null && (caller.device === null || existing.returnDeviceId === caller.device);
        if (at(body, "network") === true) {
          // A new host removing us from its network only tells us to drop our local link to it.
          if (allowed && existing !== null) {
            revokeWindows(existing);
            host.db.removePeer(id);
            host.peerBook.forget(id);
            if (existing.returnDeviceId !== null) host.db.revokeDevice(existing.returnDeviceId);
          }
          if (caller.device !== null) host.db.revokeDevice(caller.device);
          publish();
          return { status: 200, body: { ok: true } };
        }
        if (allowed && existing !== null) {
          network.remove("host", id, existing.hostName);
          reconcile();
          host.fork(push(null));
        }
        if (caller.device !== null) host.db.revokeDevice(caller.device);
        publish();
        return { status: 200, body: { ok: true } };
      }
      if (path === "/peer-code") return { status: 200, body: yield* ownInvite(at(body, "own") === true ? sender : null) };
      if (path === "/peer-invite") {
        const p = d.object(body);
        const id = d.required(p, "hostId", d.string);
        const hops = d.optional(p, "hops", d.u32, 0);
        return yield* Effect.match(inviteAt(id, hops, false), {
          onFailure: (e): PeerAnswer => ({ status: 502, body: { error: e.message } }),
          onSuccess: (invite): PeerAnswer => ({ status: 200, body: invite }),
        });
      }
      if (path === "/peer-update" || path === "/peer-update/v2") {
        // Every failure answers in the route's own envelope: { ok: false, error }, as CONTRACT.md documents.
        const legacy = path === "/peer-update";
        const action = yield* Effect.result(
          decode(body, (raw) => d.required(d.object(raw), "action", d.variant<UpdateCommand>(["check", "install", "cancel"]))),
        );
        if (action._tag === "Failure") return { status: 400, body: { ok: false, error: action.failure.message } };
        const selector = yield* Effect.result(parseSelector(body));
        if (selector._tag === "Failure") return { status: 400, body: { ok: false, error: selector.failure.message } };
        // The legacy route runs app updates only: a coding-agent selector must use /peer-update/v2.
        if (legacy && (selector.success.harness !== undefined || (selector.success.target !== undefined && selector.success.target !== "app"))) {
          return {
            status: 400,
            body: { ok: false, error: "This route runs app updates only; coding-agent updates need /peer-update/v2." },
          };
        }
        return yield* Effect.match(runUpdate(action.success, selector.success), {
          onFailure: (e): PeerAnswer => ({
            status: e.code === "bad_request" ? 400 : e.code === "unsupported" ? 422 : 502,
            body: { ok: false, error: e.message },
          }),
          onSuccess: (state): PeerAnswer => ({ status: 200, body: { ok: true, state } }),
        });
      }
      return { status: 404, body: null };
    }).pipe(
      Effect.catch((e: RpcError) =>
        Effect.succeed({
          status: e.code === "bad_request" ? 400 : e.code === "forbidden" ? 403 : 500,
          body: { error: e.message },
        }),
      ),
      Effect.catchDefect((e) => Effect.succeed({ status: 400, body: { error: messageOf(e) } })),
    );
  const start = Effect.gen(function* () {
    started = true;
    const seenThreads = new Map<string, string>();
    for (const thread of host.db.threads()) {
      if (thread.parentId === null) {
        seenThreads.set(thread.id, `${thread.status}\0${thread.title}\0${thread.closedAt}\0${thread.snoozedUntil}\0${thread.pinnedAt}`);
      }
    }
    let threadPushTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleThreadPush = () => {
      if (host.db.peers().length === 0 || threadPushTimer !== null) return;
      threadPushTimer = setTimeout(() => {
        threadPushTimer = null;
        if (started) schedulePush();
      }, 500);
    };
    const unsubscribeEvents = host.events.subscribe(({ event }) => {
      if (event.type === "thread") {
        const t = event.thread;
        if (t.parentId !== null) return;
        const sig = `${t.status}\0${t.title}\0${t.closedAt}\0${t.snoozedUntil}\0${t.pinnedAt}`;
        if (seenThreads.get(t.id) === sig) return;
        seenThreads.set(t.id, sig);
        scheduleThreadPush();
      } else if (event.type === "threadRemoved") {
        if (seenThreads.delete(event.id)) scheduleThreadPush();
      }
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        started = false;
        unsubscribeEvents();
        if (threadPushTimer !== null) {
          clearTimeout(threadPushTimer);
          threadPushTimer = null;
        }
      }),
    );
    yield* Effect.gen(function* () {
      yield* Effect.sleep(1_000);
      for (;;) {
        const rec = reconcile();
        if (rec.changed && !rec.left) publish();
        scheduleMesh();
        host.fork(sendFarewells);
        Queue.offerUnsafe(wake, undefined);
        yield* Effect.sleep(15_000);
      }
    }).pipe(Effect.forkScoped);
    yield* Effect.gen(function* () {
      for (;;) {
        yield* Queue.take(wake);
        yield* push(null);
      }
    }).pipe(Effect.forkScoped);
  });
  return {
    ...shared,
    list,
    access: () => network.own(),
    link,
    unlink,
    setAccess,
    clientJoined,
    clientRemoved,
    removeClient,
    updatePeer,
    sync: Effect.suspend(() => {
      const rec = reconcile();
      if (rec.changed && !rec.left) publish();
      return rec.left ? Effect.void : Effect.andThen(Effect.sync(() => host.fork(sendFarewells)), push(null));
    }).pipe(Effect.ensuring(Effect.sync(scheduleMesh))),
    syncPeer,
    build: () => buildPayload(),
    meshPeer,
    trustedPeerOrigin: (hostId) => meshPeer(hostId)?.address ?? null,
    peerTokenForB: (hostId) => meshPeer(hostId)?.token ?? null,
    isTrustedFull,
    peerSender: senderOf,
    inboundPeerTokenHash: (token) => (host.auth.check(token)?.device ? hashToken(token) : null),
    schedulePush,
    recordChange: shared.recordChange,
    start,
    paired,
    stampOf: (hostId) => network.get("host", hostId)?.updatedAt ?? null,
    refusal,
    peer,
    invite: (id, own) => inviteAt(id, 0, own),
    shares: isSharedSetting,
  };
}
