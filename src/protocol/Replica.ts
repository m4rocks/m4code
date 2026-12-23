// The protocol types: edited by hand, shared by the host and the client.
import type { CloseChange } from "./CloseChange";
import type { ContinuationSource } from "./ContinuationSource";
import type { ConversationCheckpoint } from "./ConversationCheckpoint";
import type { ThreadSummary } from "./ThreadSummary";

export type Replica = { hostId: string, hostName: string, id: string, version: number, guard: number, contentVersion: number, 
/**
 * Rewinding invalidates all preceding conversation snapshots.
 */
floor: number, continuedFrom?: ContinuationSource, 
/**
 * A deletion is final. A missing row in a page of results says nothing about deletion.
 */
summary: ThreadSummary | null, decision?: CloseChange, projectName: string | null, checkpoint?: ConversationCheckpoint, };
