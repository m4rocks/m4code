// The protocol types: edited by hand, shared by the host and the client.

export type GitFile = { path: string, 
/**
 * Porcelain-style two letters: index then worktree.
 */
status: string, added: number, removed: number, };
