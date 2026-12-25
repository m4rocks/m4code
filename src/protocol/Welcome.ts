// The protocol types: edited by hand, shared by the host and the client.
import type { HarnessInfo } from "./HarnessInfo";
import type { HostDescriptor } from "./HostDescriptor";
import type { PeerSummary } from "./PeerSummary";
import type { Project } from "./Project";
import type { ThreadSummary } from "./ThreadSummary";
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
 * The sequence of the last workspace event, so a reconnect can ask for what it missed.
 */
seq: number, };
