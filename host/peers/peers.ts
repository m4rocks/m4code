import { isIP } from "node:net";

import { Effect, Queue, Semaphore, type Scope } from "effect";

import type { PeerInvite } from "@/protocol/PeerInvite";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { UpdateCommand, UpdateState } from "@/protocol/UpdateState";

import { failure, messageOf, refuse, type Failure, RpcError } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import type { Host, Peers } from "../host.ts";
import type { PeerCalls } from "../rpc/host-methods.ts";
import type { Identity } from "../server/auth.ts";
import type { Paired, PeerAnswer, PeerPath } from "../server/http.ts";
import type { StoredPeer } from "../store/peers.ts";
import * as d from "../store/decode.ts";
import { parseSelector, type UpdateOptions } from "../rpc/update-methods.ts";
import { createSharedSync, isSharedSetting, type SyncNeeds } from "./sync.ts";
import { decodeSync, machine, updateState, type SyncPayload } from "./wire.ts";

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
        const why = text(at(value, "error")) || raw.trim().slice(0, 500) || `HTTP ${status}`;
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
  readonly paired: (pairing: Paired) => Effect.Effect<void>;
  readonly peer: (path: PeerPath, caller: Identity, body: unknown) => Effect.Effect<PeerAnswer>;
  readonly syncPeer: (id: string) => Effect.Effect<void, Failure>;
  readonly build: () => SyncPayload;
}

export function createPeers(host: Host, needs: PeerNeeds): PeerService {
  const shared = createSharedSync(host, needs);
  const http = needs.transport ?? transport;
  const runUpdate = needs.runUpdate ?? ((action: UpdateCommand) => host.updates.command(action));
  const now = needs.now ?? Date.now;
  const wake = Effect.runSync(Queue.sliding<void>(1));
  let started = false;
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
  const decode = <A>(raw: unknown, from: d.Decoder<A>): Effect.Effect<A, Failure> =>
    Effect.try({ try: () => from(raw), catch: (e) => failure(messageOf(e), e) });
  const post = (address: string, route: string, token: string | null, body: unknown) =>
    http.request("POST", `${address}${route}`, token, body);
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
        });
    return out.sort(
      (a, b) => Number(b.linked) - Number(a.linked) || (a.hostName < b.hostName ? -1 : a.hostName > b.hostName ? 1 : 0),
    );
  };
  const publish = () => host.events.publish({ type: "peers", peers: list() });
  const senderOf = (caller: Identity): string | null =>
    caller.device === null ? null : (host.db.peers().find((p) => p.returnDeviceId === caller.device)?.hostId ?? null);
  const replaceReturn = (id: string, device: string) => {
    const old = host.db.peer(id)?.returnDeviceId;
    if (old != null && old !== device) host.db.revokeDevice(old);
  };
  const store = (peer: StoredPeer) => {
    for (const old of host.db.peers())
      if (old.hostId !== peer.hostId && old.address === peer.address) {
        if (old.returnDeviceId !== null) host.db.revokeDevice(old.returnDeviceId);
        host.db.removePeer(old.hostId);
        host.peerBook.forget(old.hostId);
      }
    host.db.upsertPeer(peer);
  };
  const revokeWindows = (peer: StoredPeer) => {
    for (const id of host.db.devicesOfPeer(`m4code Desktop (${peer.hostName})`, peer.hostId)) host.db.revokeDevice(id);
  };
  const isLoopbackOrigin = (origin: string) => loopback(new URL(origin).hostname.replace(/^\[|\]$/g, ""));
  const apply = (incoming: SyncPayload, reachableBecame = false): Effect.Effect<{ changed: boolean; senderThreadsChanged: boolean }> =>
    Effect.gen(function* () {
      const sender = incoming.fromEnvironmentId;
      let peersChanged = false;
      let senderThreadsChanged = false;
      if (sender !== "" && sender !== host.environmentId) {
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
        peersChanged = host.peerBook.recordMachine(sender, incoming.fromMachine) || peersChanged;
        peersChanged = host.peerBook.recordClients(sender, incoming.devices) || peersChanged;
        peersChanged = host.peerBook.recordUpdate(sender, incoming.fromUpdate ?? null) || peersChanged;
        senderThreadsChanged = host.peerBook.recordThreads(sender, incoming.threads);
        peersChanged = senderThreadsChanged || peersChanged;
        const named = new Set<string>();
        for (const p of incoming.peers) {
          if (p.hostId === "" || p.hostId === host.environmentId || host.db.peer(p.hostId) !== null) continue;
          const address = yield* normalizePeerOrigin(p.address).pipe(Effect.orElseSucceed(() => null));
          if (address === null) continue;
          named.add(p.hostId);
          peersChanged = host.peerBook.recordMachine(p.hostId, p.machine) || peersChanged;
          if (p.reachable || p.clients.length > 0)
            peersChanged = host.peerBook.recordClients(p.hostId, p.clients) || peersChanged;
          peersChanged = host.peerBook.recordThreads(p.hostId, p.threads) || peersChanged;
          peersChanged = host.peerBook.recordUpdate(p.hostId, p.update ?? null) || peersChanged;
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
      const changed = yield* shared.apply(incoming);
      if (peersChanged || reachableBecame) publish();
      if (changed) host.fork(push(sender));
      return { changed, senderThreadsChanged };
    });
  const syncPeer = (id: string): Effect.Effect<void, Failure> =>
    syncLock(id).withPermit(
      Effect.suspend(() =>
        Effect.gen(function* () {
          const peer = host.db.peer(id);
          if (peer === null) return yield* failure("Peer not found.");
          const reply = yield* post(peer.address, "/sync/v2", peer.token, shared.build()).pipe(
            Effect.flatMap((raw) => decode(raw, decodeSync)),
            Effect.tapError((e) =>
              Effect.sync(() => {
                const before = host.db.peer(id);
                if (before === null) return;
                const kept = host.db.updatePeerStatus({ ...peer, lastError: e.message }, null);
                // Only the transition from reachable to unreachable is news; a desktop that stays away gives
                // potentially different socket words (ECONNRESET mid-shutdown, ECONNREFUSED after) every sweep.
                if (kept && before.lastError === null) publish();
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
          const becameReachable = before !== null && !isReachable(before);
          yield* apply({ ...reply, fromEnvironmentId: id }, becameReachable);
          needs.pullReplicas?.(peer);
        }),
      ),
    );
  const push = (exclude: string | null): Effect.Effect<void> =>
    Effect.suspend(() =>
      Effect.forEach(
        host.db.peers().filter((p) => p.hostId !== exclude),
        (p) => syncPeer(p.hostId).pipe(Effect.ignore),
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
      const answer = yield* decode(raw, (raw) => {
        const p = d.object(raw);
        return {
          hostId: d.required(p, "hostId", d.string),
          hostName: d.required(p, "hostName", d.string),
          address: d.required(p, "address", d.string) || via.address,
          code: d.required(p, "code", d.string),
          expiresAt: d.required(p, "expiresAt", d.i64),
        };
      }).pipe(Effect.mapError((e) => refuse("failed", e.message)));
      return { ...answer, address: yield* normalizePeerOrigin(answer.address) };
    });
  const paired = (pairing: Paired): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (pairing.peer == null) {
        // The new device is what its link calls with from now on, so an unlink from it still matches.
        if (pairing.replaced !== null) host.db.moveReturnDevice(pairing.replaced, pairing.deviceId);
        return;
      }
      const p = d.object(pairing.peer);
      const id = d.required(p, "environmentId", d.string);
      const token = d.required(p, "token", d.string);
      if (id === "" || id === host.environmentId || token === "") return;
      const address = yield* normalizePeerOrigin(d.required(p, "address", d.string));
      const known = host.db.peer(id);
      // Only trust a new address for an already-known peer when the caller proved ownership of that peer's own
      // return device token (not some other device's token).
      const ownsExisting = known !== null && pairing.replaced !== null && known.returnDeviceId === pairing.replaced;
      const probe = known !== null && !ownsExisting ? known.address : address;
      const raw = yield* post(probe, "/sync/v2", token, {
        protocolVersion: 2,
        fromEnvironmentId: "",
        fromHostName: "",
      });
      const reply = yield* decode(raw, decodeSync);
      if (reply.fromEnvironmentId !== id) return;
      replaceReturn(id, pairing.deviceId);
      store({
        hostId: id,
        hostName: d.required(p, "hostName", d.string) || id,
        address,
        token,
        returnDeviceId: pairing.deviceId,
        lastReachedAt: now(),
        lastError: null,
      });
      host.peerBook.removeDiscovered(id);
      publish();
      host.fork(syncPeer(id).pipe(Effect.ignore));
    }).pipe(
      Effect.catch(() => Effect.void),
      Effect.catchDefect(() => Effect.void),
    );
  const link: PeerCalls["link"] = (rawAddress, rawCode) =>
    Effect.gen(function* () {
      const address = yield* normalizePeerOrigin(rawAddress);
      const code = rawCode.replace(/[^0-9]/g, "");
      if (code.length !== 6) return yield* refuse("bad_request", "Enter the 6-digit pairing code.");
      const descriptor = yield* http.request("GET", `${address}/.well-known/m4code/host`, null, null).pipe(
        Effect.flatMap((raw) =>
          decode(raw, (raw) => {
            const p = d.object(raw);
            return {
              environmentId: d.required(p, "environmentId", d.string),
              hostName: d.required(p, "hostName", d.string),
              protocolVersion: d.required(p, "protocolVersion", d.u32),
              machine: d.maybe(p, "machine", machine),
            };
          }),
        ),
        Effect.mapError((e) => refuse("failed", e.message)),
      );
      if (descriptor.protocolVersion !== 2)
        return yield* refuse("bad_request", "Update m4code on both machines before linking them.");
      if (descriptor.environmentId === host.environmentId)
        return yield* refuse("bad_request", "That address belongs to this machine.");
      const ownAddress = host.network.address();
      const canReturn =
        ownAddress !== null && (isLoopbackOrigin(address) || !isLoopbackOrigin(ownAddress));
      const minted = canReturn ? host.auth.mintDevice(`Peer · ${descriptor.hostName}`) : null;
      const reply = yield* post(address, "/pair", null, {
        code,
        name: `Peer · ${host.hostName}`,
        replaces: host.db.peer(descriptor.environmentId)?.token ?? null,
        peer:
          minted === null
            ? null
            : { environmentId: host.environmentId, hostName: host.hostName, address: ownAddress, token: minted.token },
      }).pipe(
        Effect.flatMap((raw) =>
          decode(raw, (raw) => {
            const p = d.object(raw);
            return {
              token: d.required(p, "token", d.string),
              hostName: d.maybe(p, "hostName", d.string),
              environmentId: d.maybe(p, "environmentId", d.string),
            };
          }),
        ),
        Effect.mapError((e) => {
          if (minted !== null) host.db.revokeDevice(minted.deviceId);
          return refuse("forbidden", e.message);
        }),
      );
      if (reply.environmentId !== null && reply.environmentId !== descriptor.environmentId) {
        if (minted !== null) host.db.revokeDevice(minted.deviceId);
        return yield* refuse("forbidden", "The peer identity changed during pairing.");
      }
      const id = descriptor.environmentId;
      if (minted !== null) replaceReturn(id, minted.deviceId);
      const peer: StoredPeer = {
        hostId: id,
        hostName: reply.hostName ?? descriptor.hostName,
        address,
        token: reply.token,
        returnDeviceId: minted?.deviceId ?? host.db.peer(id)?.returnDeviceId ?? null,
        lastReachedAt: now(),
        lastError: null,
      };
      store(peer);
      host.peerBook.recordMachine(id, descriptor.machine);
      host.peerBook.removeDiscovered(id);
      publish();
      yield* syncPeer(id).pipe(Effect.ignore);
      return list().find((p) => p.hostId === id)!;
    });
  const unlink: PeerCalls["unlink"] = (id) =>
    Effect.sync(() => {
      const peer = host.db.removePeer(id);
      host.peerBook.forget(id);
      if (peer !== null) {
        if (peer.returnDeviceId !== null) host.db.revokeDevice(peer.returnDeviceId);
        revokeWindows(peer);
        host.fork(post(peer.address, "/peer-unlink", peer.token, { environmentId: host.environmentId }).pipe(Effect.ignore));
      }
      publish();
    });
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
        host.peerBook.recordUpdate(peer.hostId, reply.state);
        publish();
      }
      return reply.state;
    });
  const peer: PeerService["peer"] = (path, caller, body) =>
    Effect.gen(function* () {
      if (!caller.scopes.includes("orchestrate"))
        return { status: 403, body: { error: "This device lacks orchestrate permission." } };
      const sender = senderOf(caller);
      if (path === "/sync" || path === "/sync/v2") {
        const decoded = yield* decode(body, decodeSync).pipe(Effect.mapError((e) => refuse("bad_request", e.message)));
        const { senderThreadsChanged } = yield* apply({ ...decoded, fromEnvironmentId: sender ?? "" });
        // Pull updated session replicas right away instead of waiting for our own 15 s peer sweep.
        if (sender !== null && senderThreadsChanged) {
          const storedPeer = host.db.peer(sender);
          if (storedPeer !== null) needs.pullReplicas?.(storedPeer);
        }
        return { status: 200, body: shared.build() };
      }
      if (path === "/peer-unlink") {
        const id = text(at(body, "environmentId"));
        if (id === null) return yield* refuse("bad_request", "Missing environmentId.");
        const existing = host.db.peer(id);
        if (existing !== null && (caller.device === null || existing.returnDeviceId === caller.device)) {
          revokeWindows(existing);
          host.db.removePeer(id);
          host.peerBook.forget(id);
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
    link,
    unlink,
    updatePeer,
    sync: push(null),
    syncPeer,
    schedulePush,
    recordChange: shared.recordChange,
    start,
    paired,
    peer,
    invite: (id, own) => inviteAt(id, 0, own),
    shares: isSharedSetting,
  };
}
