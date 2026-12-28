import { Effect } from "effect";

import { failure, type Failure } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import type { Host } from "../host.ts";
import type { StoredPeer } from "../store/peers.ts";
import { createNetwork } from "./network.ts";
import { PeerRefusal, type PeerTransport } from "./peers.ts";

/** Upper and lower case count as the same, for ASCII letters only: a device's name is matched, not interpreted. */
const same = (a: string, b: string): boolean => lower(a) === lower(b);
const lower = (words: string): string => words.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Where a tool call about another session goes: null is this host, else the linked desktop to ask. */
export const resolveDevice = (host: Host, wanted: string | null): Effect.Effect<StoredPeer | null, Failure> =>
  Effect.suspend(() => {
    const name = wanted?.trim() ?? "";
    if (name === "" || same(name, "this") || same(name, "local")) return Effect.succeed(null);
    const named = (id: string, hostName: string) => id === name || same(hostName, name);
    if (named(host.environmentId, host.hostName)) return Effect.succeed(null);
    const linked = host.db.peers();
    const peer = linked.find((p) => named(p.hostId, p.hostName));
    if (peer !== undefined) return Effect.succeed(peer);
    const seen = host.peerBook.discovered.find((p) => named(p.hostId, p.hostName));
    if (seen !== undefined) {
      return Effect.fail(
        failure(
          `Device “${seen.hostName}” is visible through another peer, not linked directly to this device. Link it in Settings → Devices first.`,
        ),
      );
    }
    const names = [host.hostName, ...linked.map((p) => p.hostName)];
    return Effect.fail(failure(`No device “${name}”. Available devices: ${names.join(", ")}.`));
  });

/** The linked desktop that owns a session, by the lists they last sent. A controlled peer only speaks for a session no full peer claims. */
export const peerForThread = (host: Host, threadId: string): StoredPeer | null => {
  const candidates = host.db.peers().filter((peer) => host.peerBook.threadsOf(peer.hostId).some((thread) => thread.id === threadId));
  if (candidates.length === 0) return null;
  const network = createNetwork({ db: host.db, environmentId: host.environmentId });
  return candidates.find((peer) => network.accessOf(peer.hostId) === "full") ?? candidates[0] ?? null;
};

/** Ask a linked desktop to carry out a tool call there. Fails with its words when it refuses. */
export const callPeerBridge = (
  transport: PeerTransport,
  peer: StoredPeer,
  body: unknown,
  patienceMs: number,
): Effect.Effect<string, Failure> =>
  transport.request("POST", `${peer.address}/peer-bridge`, peer.token, body, patienceMs).pipe(
    Effect.mapError((error) =>
      failure(
        error.cause instanceof PeerRefusal
          ? `Device “${peer.hostName}” refused the request: ${error.message}`
          : error.message.replace(/^Could not reach \S+:/, `Could not reach device “${peer.hostName}”:`),
        error,
      ),
    ),
    Effect.flatMap((reply) => {
      const words = text(at(reply, "text"));
      if (words === null || typeof at(reply, "ok") !== "boolean") return Effect.fail(failure(`Invalid reply from device “${peer.hostName}”.`));
      return at(reply, "ok") === true ? Effect.succeed(words) : Effect.fail(failure(words));
    }),
  );
