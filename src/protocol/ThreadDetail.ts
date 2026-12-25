// The protocol types: edited by hand, shared by the host and the client.
import type { Entry } from "./Entry";
import type { EntryOrigin } from "./EntryOrigin";
import type { ThreadState } from "./ThreadState";
import type { ThreadSummary } from "./ThreadSummary";

/**
 * Everything about one thread beyond its row: the conversation and the session's live state.
 */
export type ThreadDetail = { summary: ThreadSummary, entries: Array<Entry>, entryTimestamps?: Array<number | null>, 
/**
 * Per entry, how a user message arrived when not the usual way (`EntryOrigin`); `null` elsewhere.
 */
entryOrigins?: Array<EntryOrigin | null>, state: ThreadState, };
