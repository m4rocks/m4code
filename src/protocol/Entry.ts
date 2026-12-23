// The protocol types: edited by hand, shared by the host and the client.
import type { NoticeEvent } from "./NoticeEvent";
import type { ToolCall } from "./ToolCall";

/**
 * One block of the conversation, in the order it arrived.
 */
export type Entry = { "User": string } | { "Agent": string } | { "Thought": string } | { "Tool": ToolCall } | { "Notice": { text: string, error: boolean, event?: NoticeEvent | null, 
/**
 * Linked child session id when this notice refers to a subagent.
 */
threadId?: string | null, } } | { "WorkspaceBoundary": string };
