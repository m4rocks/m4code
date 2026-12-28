import { isIP } from "node:net";

import { Effect } from "effect";

import type { NetworkAccess } from "@/protocol/NetworkMember";
import type { PeerInvite } from "@/protocol/PeerInvite";
import type { PeerSummary } from "@/protocol/PeerSummary";

import type { RpcError } from "../base/errors.ts";
import type { Host } from "../host.ts";
import type { StoredPeer } from "../store/peers.ts";
import type { Network } from "./network.ts";

export interface MeshNeeds {
  readonly host: Host;
  readonly network: Network;
  readonly now: () => number;
  readonly inviteAt: (id: string, hops: number, own: boolean) => Effect.Effect<PeerInvite, RpcError>;
  readonly alternateInvite: (id: string) => Effect.Effect<PeerInvite, RpcError>;
  readonly isDead: (id: string, token: string) => boolean;
  readonly link: (
    address: string,
    code: string,
    access: NetworkAccess,
    options: { readonly mesh: true; readonly targetId: string },
  ) => Effect.Effect<PeerSummary, RpcError>;
}

interface Target {
  readonly id: string;
  readonly kind: "discovered" | "relink" | "dead";
  readonly access: NetworkAccess;
}

interface AttemptState {
  since: number;
  attempts: number;
  nextAt: number;
  inFlight: boolean;
}

const loopback = (host: string) => host === "localhost" || host === "::1" || (host.startsWith("127.") && isIP(host) === 4);
const sameSide = (address: string): string => {
  try {
    return new URL(address).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
};
const MIN_BACKOFF = 5_000;
const MAX_BACKOFF = 5 * 60_000;
const WAIT_OTHER = 60_000;

/**
 * Links full hosts to each other without asking the user: one attempt per target at a time, backing off from 5 s to
 * 5 minutes. Never throws and never blocks a sync or sweep.
 */
export function createMesh(needs: MeshNeeds) {
  const { host, network, now } = needs;
  const states = new Map<string, AttemptState>();

  const hasReturnToken = (peer: StoredPeer): boolean => {
    if (peer.returnDeviceId === null) return false;
    return host.db.devices().some((device) => device.id === peer.returnDeviceId);
  };

  const canReturn = (peer: StoredPeer): boolean => {
    const own = host.network.address();
    if (own === null) return false;
    const target = sameSide(peer.address);
    if (target === "") return false;
    return loopback(target) || !loopback(sameSide(own));
  };

  const targets = (): Target[] => {
    const out: Target[] = [];
    const own = host.network.address();
    for (const seen of host.peerBook.discovered) {
      if (seen.hostId === host.environmentId || !seen.reachable) continue;
      if (host.db.peer(seen.hostId) !== null) continue;
      if (network.isRemoved("host", seen.hostId)) continue;
      out.push({ id: seen.hostId, kind: "discovered", access: network.accessOf(seen.hostId) });
    }
    for (const peer of host.db.peers()) {
      if (peer.hostId === host.environmentId) continue;
      if (network.isRemoved("host", peer.hostId)) continue;
      const access = network.accessOf(peer.hostId);
      if (needs.isDead(peer.hostId, peer.token)) {
        out.push({ id: peer.hostId, kind: "dead", access });
        continue;
      }
      if (access !== "full") continue;
      if (own === null || hasReturnToken(peer) || !canReturn(peer)) continue;
      out.push({ id: peer.hostId, kind: "relink", access: "full" });
    }
    return out;
  };

  const attempt = (target: Target): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (network.isRemoved("host", target.id)) return false;
      if (target.kind === "discovered" && host.db.peer(target.id) !== null) return true;
      const access = network.accessOf(target.id);
      if (network.own() !== "full") return false;
      const invite =
        target.kind === "dead"
          ? yield* needs.alternateInvite(target.id)
          : yield* needs.inviteAt(target.id, 0, false);
      yield* needs.link(invite.address, invite.code, access, { mesh: true, targetId: target.id });
      // One that pairs and then refuses its own new token is tried again later, not at once and forever.
      const linked = host.db.peer(target.id);
      return linked !== null && !needs.isDead(target.id, linked.token);
    }).pipe(
      Effect.catch(() => Effect.succeed(false)),
      Effect.catchDefect(() => Effect.succeed(false)),
    );

  const schedule = (target: Target, state: AttemptState): void => {
    state.inFlight = true;
    host.fork(
      attempt(target).pipe(
        Effect.tap((ok) =>
          Effect.sync(() => {
            if (ok) {
              if (states.get(target.id) === state) states.delete(target.id);
              return;
            }
            state.attempts += 1;
            const delay = Math.min(MAX_BACKOFF, MIN_BACKOFF * 2 ** Math.min(state.attempts - 1, 10));
            state.nextAt = now() + delay;
          }),
        ),
        Effect.catchDefect(() => Effect.void),
        // Also when it is interrupted, or no later sweep would try this computer again.
        Effect.ensuring(
          Effect.sync(() => {
            state.inFlight = false;
          }),
        ),
      ),
    );
  };

  /** Start every eligible attempt; callers trigger it after syncs, sweeps and local changes. */
  const trigger: Effect.Effect<void> = Effect.suspend(() => {
    if (network.own() !== "full") return Effect.void;
    const list = targets();
    const ids = new Set(list.map((target) => target.id));
    for (const [id, state] of states) {
      if (!ids.has(id) && !state.inFlight) states.delete(id);
    }
    const at = now();
    for (const target of list) {
      let state = states.get(target.id);
      if (state === undefined) {
        state = { since: at, attempts: 0, nextAt: 0, inFlight: false };
        states.set(target.id, state);
      }
      if (state.inFlight || at < state.nextAt) continue;
      // Two full hosts that discover each other through another must not both dial at once; the larger id waits a
      // minute to see whether the smaller one links first.
      if (
        target.kind === "discovered" &&
        target.access === "full" &&
        host.environmentId > target.id &&
        at - state.since < WAIT_OTHER
      )
        continue;
      schedule(target, state);
    }
    return Effect.void;
  });

  return { trigger };
}
