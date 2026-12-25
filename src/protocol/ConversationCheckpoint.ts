// The protocol types: edited by hand, shared by the host and the client.

export type ConversationCheckpoint = { version: number, savedAt: number, branch: string | null, head: string | null, dirty: boolean | null, 
/**
 * SHA-256 of each successive UTF-8 slice of the serialized conversation.
 */
blocks: Array<string>, 
/**
 * Only the browser cache embeds the blocks. Hosts share them by digest.
 */
chunks?: Array<string>, };
