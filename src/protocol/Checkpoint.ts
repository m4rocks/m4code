// The protocol types: edited by hand, shared by the host and the client.

export type Checkpoint = { ordinal: number, 
/**
 * The hidden ref holding the tree as it was before turn `ordinal`.
 */
gitRef: string, 
/**
 * The conversation length when the turn started, so a rewind knows where to cut.
 */
entryIndex: number, createdAt: number, prompt: string, };
