// The protocol types: edited by hand, shared by the host and the client.
import type { ToolContent } from "./ToolContent";
import type { ToolDetails } from "./ToolDetails";
import type { ToolStatus } from "./ToolStatus";

export type ToolCall = { id: string, title: string, 
/**
 * ACP's tool kind: read, edit, execute, search, fetch, think, other.
 */
kind: string, status: ToolStatus, content: Array<ToolContent>, 
/**
 * The files it acts on, with a line when the agent named one.
 */
locations: Array<[string, number | null]>, 
/**
 * The agent type, when the call runs one of the harness's own subagents (`subagent_type`).
 */
subagent: string | null, 
/**
 * The child thread projected for this native subagent call, so the UI opens it the same way as a cross-harness child.
 */
child_thread_id?: string | null, 
/**
 * The adapter says the call runs on after its turn ends, until an update says it ended
 * (`_meta.m4code.background`), as a subagent started in the background does. The turn ending doesn't settle it.
 */
background?: boolean, details?: ToolDetails, };
