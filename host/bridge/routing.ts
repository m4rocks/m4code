/** Where a tool call about a session is answered: here, or on a linked desktop over its `/peer-bridge`. */
import { Effect } from "effect";

import type { EntryOrigin } from "@/protocol/EntryOrigin";

import type { Failure } from "../base/errors.ts";
import type { Host } from "../host.ts";
import type { PeerTransport } from "../peers/peers.ts";
import { callPeerBridge, peerForThread, resolveDevice } from "../peers/targets.ts";
import type { StoredPeer } from "../store/peers.ts";

/** How long a peer gets for what it answers at once. */
export const PEER_PATIENCE_MS = 15_000;

export function originOf(host: Host, asking: string): EntryOrigin | null {
  const thread = host.db.thread(asking);
  return thread === null ? null : { kind: "session", id: thread.id, title: thread.title };
}

export interface Forwarding {
  readonly origin?: EntryOrigin | null;
  readonly fromHost?: string;
  /** Unix seconds, as desktops send it to each other. */
  readonly deadline?: number;
  readonly patienceMs?: number;
}

export const forwarder =
  (host: Host, transport: PeerTransport) =>
  (peer: StoredPeer, tool: string, args: unknown, asking: string, how: Forwarding = {}): Effect.Effect<string, Failure> =>
    Effect.suspend(() =>
      callPeerBridge(
        transport,
        peer,
        {
          tool,
          args,
          origin: originOf(host, asking),
          fromHarness: host.db.thread(asking)?.harness ?? null,
          fromHost: how.fromHost ?? host.hostName,
          deadline: how.deadline ?? null,
        },
        how.patienceMs ?? PEER_PATIENCE_MS,
      ),
    );

export type Forward = ReturnType<typeof forwarder>;

/** Where the session `id` lives (null is here): a named device wins, then this host, then what linked ones last listed. */
export const targetOf = (host: Host, id: string, device: string | null): Effect.Effect<StoredPeer | null, Failure> =>
  Effect.map(resolveDevice(host, device), (named) => {
    // Two computers can share a name, which then means this one: the id says which has the session.
    if (named === null && host.db.thread(id) === null) return peerForThread(host, id);
    return named;
  });
