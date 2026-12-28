import { isDeepStrictEqual } from "node:util";

import type { Device } from "@/protocol/Device";
import type { MachineKind } from "@/protocol/MachineKind";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { UpdateState } from "@/protocol/UpdateState";

/** A host heard of through one this host is linked to. */
export interface DiscoveredPeer {
  readonly hostId: string;
  readonly hostName: string;
  readonly address: string;
  readonly viaHostId: string;
  readonly reachable: boolean;
}

/**
 * What linked hosts said about themselves and each other, kept while this host runs: a client that cannot reach a host
 * still sees its sessions and devices. Every `record` answers whether it changed anything.
 */
export class PeerBook {
  readonly #isLinked: (hostId: string) => boolean;
  readonly #discovered = new Map<string, DiscoveredPeer>();
  readonly #clients = new Map<string, readonly Device[]>();
  readonly #threads = new Map<string, readonly ThreadSummary[]>();
  readonly #machines = new Map<string, MachineKind>();
  readonly #updates = new Map<string, UpdateState>();

  constructor(isLinked: (hostId: string) => boolean) {
    this.#isLinked = isLinked;
  }

  get discovered(): readonly DiscoveredPeer[] {
    return [...this.#discovered.values()];
  }

  /** A host two linked ones both name keeps what the first said while that one is still linked, so it does not flip
   * between them, and announce a change, every sync. */
  recordDiscovered(peer: DiscoveredPeer): boolean {
    const known = this.#discovered.get(peer.hostId);
    if (known !== undefined && known.viaHostId !== peer.viaHostId && this.#isLinked(known.viaHostId)) return false;
    return replace(this.#discovered, peer.hostId, peer);
  }

  removeDiscovered(hostId: string): void {
    this.#discovered.delete(hostId);
  }

  /** Drop the hosts heard of through `via` that it no longer names. Whether any went. */
  pruneVia(via: string, stillNamed: ReadonlySet<string>): boolean {
    const gone = this.discovered.filter((peer) => peer.viaHostId === via && !stillNamed.has(peer.hostId));
    for (const { hostId } of gone) this.#drop(hostId);
    return gone.length > 0;
  }

  /** Forget an unlinked host: itself, its clients, and every host heard of only through it. */
  forget(hostId: string): boolean {
    const via = this.pruneVia(hostId, new Set());
    const own = this.#drop(hostId);
    return via || own;
  }

  /** Forget everything, as when this host leaves the network or becomes controlled. */
  clear(): boolean {
    const had =
      this.#discovered.size > 0 ||
      this.#clients.size > 0 ||
      this.#threads.size > 0 ||
      this.#updates.size > 0 ||
      this.#machines.size > 0;
    this.#discovered.clear();
    this.#clients.clear();
    this.#threads.clear();
    this.#machines.clear();
    this.#updates.clear();
    return had;
  }

  #drop(hostId: string): boolean {
    const results = [
      this.#discovered.delete(hostId),
      this.#clients.delete(hostId),
      this.#threads.delete(hostId),
      this.#machines.delete(hostId),
      this.#updates.delete(hostId),
    ];
    return results.some(Boolean);
  }

  recordClients(hostId: string, clients: readonly Device[]): boolean {
    return replace(this.#clients, hostId, clients.map((client) => ({ ...client, current: false })));
  }

  clientsOf(hostId: string): readonly Device[] {
    return this.#clients.get(hostId) ?? [];
  }

  recordThreads(hostId: string, threads: readonly ThreadSummary[]): boolean {
    return replace(this.#threads, hostId, threads);
  }

  threadsOf(hostId: string): readonly ThreadSummary[] {
    return this.#threads.get(hostId) ?? [];
  }

  /** What a host says it runs on. One that does not say leaves what is known. */
  recordMachine(hostId: string, machine: MachineKind | null): boolean {
    return machine !== null && replace(this.#machines, hostId, machine);
  }

  machineOf(hostId: string): MachineKind | null {
    return this.#machines.get(hostId) ?? null;
  }

  recordUpdate(hostId: string, update: UpdateState | null): boolean {
    if (update === null) {
      const had = this.#updates.has(hostId);
      this.#updates.delete(hostId);
      return had;
    }
    // A state older than the one already recorded (by its monotonic stamp) is stale: a sync that left before a
    // newer report must not roll the recorded state back.
    const existing = this.#updates.get(hostId);
    if (
      existing !== undefined &&
      typeof existing.updatedAt === "number" &&
      typeof update.updatedAt === "number" &&
      update.updatedAt < existing.updatedAt
    )
      return false;
    return replace(this.#updates, hostId, update);
  }

  updateOf(hostId: string): UpdateState | null {
    return this.#updates.get(hostId) ?? null;
  }
}

function replace<T>(map: Map<string, T>, key: string, value: T): boolean {
  if (map.has(key) && isDeepStrictEqual(map.get(key), value)) return false;
  map.set(key, value);
  return true;
}
