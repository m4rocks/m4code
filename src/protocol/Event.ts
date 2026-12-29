// The protocol types: edited by hand, shared by the host and the client.
import type { ArchitectureJob } from "./ArchitectureJob";
import type { CloseChange } from "./CloseChange";
import type { Entry } from "./Entry";
import type { EntryOrigin } from "./EntryOrigin";
import type { HarnessInfo } from "./HarnessInfo";
import type { NetworkAccess, NetworkMember } from "./NetworkMember";
import type { NotifyKind } from "./NotifyKind";
import type { PeerSummary } from "./PeerSummary";
import type { Project } from "./Project";
import type { ThreadState } from "./ThreadState";
import type { ThreadSummary } from "./ThreadSummary";
import type { UpdateCommand, UpdateState } from "./UpdateState";
import type { UsageWindow } from "./UsageWindow";
import type { JsonValue } from "./serde_json/JsonValue";

/**
 * A host-to-client notification: `{"jsonrpc":"2.0","method":"event","params":Event}`.
 */
export type Event = { "type": "thread", seq: number, thread: ThreadSummary, } | { "type": "threadRemoved", seq: number, id: string, } | { "type": "projects", seq: number, projects: Array<Project>, } | { "type": "harnesses", harnesses: Array<HarnessInfo>, } | { "type": "usage", windows: Array<UsageWindow>, } | { "type": "settings", settings: JsonValue, } | { "type": "peers", peers: Array<PeerSummary>, access?: NetworkAccess, } | { "type": "memberJoined", member: NetworkMember, } | { "type": "update", update: UpdateState, } | { "type": "updateCommand", command: UpdateCommand, requestId: string, } | { "type": "closeChange", change: CloseChange, } | { "type": "replicasChanged", } | { "type": "entry", threadId: string, index: number, entry: Entry, origin?: EntryOrigin, } | { "type": "append", threadId: string, index: number, at: number, text: string, } | { "type": "truncate", threadId: string, len: number, } | { "type": "state", threadId: string, state: ThreadState, } | { "type": "terminal", id: string, data: string, seq?: number, replay?: boolean, } | { "type": "terminalExit", id: string, code: number | null, detached?: boolean, } | { "type": "lsp", id: string, message: JsonValue, } | { "type": "lspExit", id: string, } | { "type": "filesChanged", root: string, paths: Array<string>, } | { "type": "architecture", project: string, job: ArchitectureJob, } | { "type": "notify", threadId: string | null, title: string, body: string, kind: NotifyKind, };
