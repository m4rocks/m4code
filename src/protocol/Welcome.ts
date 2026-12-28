// The protocol types: edited by hand, shared by the host and the client.
import type { HarnessInfo } from "./HarnessInfo";
import type { HostDescriptor } from "./HostDescriptor";
import type { NetworkAccess } from "./NetworkMember";
import type { PeerSummary } from "./PeerSummary";
import type { Project } from "./Project";
import type { ThreadSummary } from "./ThreadSummary";
import type { UpdateState } from "./UpdateState";
import type { UsageWindow } from "./UsageWindow";
import type { JsonValue } from "./serde_json/JsonValue";

/**
 * The reply to `host.hello`: everything a client needs to draw the first frame.
 */
export type Welcome = { host: HostDescriptor, home: string, projects: Array<Project>, threads: Array<ThreadSummary>, harnesses: Array<HarnessInfo>, usage: Array<UsageWindow>, settings: JsonValue, 
/**
 * Linked and discovered peer hosts known to this machine.
 */
peers: Array<PeerSummary>, 
/**
 * What this host itself may do in the network. Absent from a host before access levels, which means `full`.
 */
access?: NetworkAccess,
/**
 * App update state reported by this host's desktop shell (or non-updatable host fallback).
 */
update?: UpdateState,
/**
 * The sequence of the last workspace event, so a reconnect can ask for what it missed.
 */
seq: number,
/** Per-process boot token paired with `seq` for conditional reconnects (`ifBootId` + `ifSeq`). */
bootId?: string,
/** True when `ifBootId`/`ifSeq` matched the host's current state and `threads`/`projects` were omitted. */
threadsUnchanged?: boolean, };
