// The protocol types: edited by hand, shared by the host and the client.

/**
 * What a new worktree's branch starts from: origin's default branch (fetched first), or the commit the main checkout
 * is on.
 */
export type WorktreeBase = "main" | "current";
