// The protocol types: edited by hand, shared by the host and the client.
import type { EntryOrigin } from "./EntryOrigin";
import type { HandoffTarget } from "./HandoffTarget";

export type QueuedMessage = { id: string, text: string, attachments: Array<string>, createdAt: number, 
/**
 * Where the message came from, when not straight from the user's composer.
 */
origin?: EntryOrigin, 
/**
 * The agent that is to read it, when that is not the one the session had: the session moves there first, once the
 * message's turn comes.
 */
handoff?: HandoffTarget, };
