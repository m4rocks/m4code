// The protocol types: edited by hand, shared by the host and the client.
import type { EntryOrigin } from "./EntryOrigin";
import type { HandoffTarget } from "./HandoffTarget";

/**
 * `message.send`. `steer` delivers it into the running turn where the harness can take that; otherwise it queues.
 */
export type SendMessage = { threadId: string, text: string, attachments: Array<string>, steer: boolean, 
/**
 * When set, move the thread to this harness before delivering the message (waiting for the running turn if queued).
 */
handoff?: HandoffTarget, 
/**
 * How the message came about when the user did not type it, such as a retry. Only origins a client may claim
 * (`EntryOrigin::from_client`) are kept.
 */
origin?: EntryOrigin,
/**
 * Set by a durable client outbox so a replay after a drop returns the first result instead of sending twice.
 */
commandId?: string, };
