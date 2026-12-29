// The protocol types: edited by hand, shared by the host and the client.
import type { Device } from "./Device";
import type { MachineKind } from "./MachineKind";
import type { NetworkAccess } from "./NetworkMember";
import type { ThreadSummary } from "./ThreadSummary";
import type { UpdateState } from "./UpdateState";

/**
 * Another m4code host linked directly to this host or discovered through a linked peer.
 */
export type PeerSummary = { hostId: string, hostName: string, address: string, linked: boolean, reachable: boolean, lastReachedAt: number | null, lastError: string | null, viaHostId: string | null, machine: MachineKind | null, clients: Array<Device>, 
/**
 * Its recent sessions as of its last sync, for a client that cannot reach it to list them anyway.
 */
threads: Array<ThreadSummary>,
/**
 * Its last reported app update state, if known.
 */
update?: UpdateState | null,
/**
 * What it may do in the network. A host from before access levels says nothing, which means `full`.
 */
access?: NetworkAccess,
/**
 * The live-mesh capabilities it advertised in its last sync (`peer-proxy-v1`, `peer-live-v1`, …), when known.
 */
liveCapabilities?: string[],
/**
 * Whether live cross-device proxy calls and event streaming can reach it now: trusted Full, reachable, and
 * advertising both `peer-proxy-v1` and `peer-live-v1`.
 */
live?: boolean, };
