// The protocol types: edited by hand, shared by the host and the client.
import type { WorktreeSession } from "./WorktreeSession";

/**
 * `worktrees.inspect`: what removing a worktree would throw away, and who still works in it.
 */
export type WorktreeLeftovers = { folder: string, 
/**
 * Changed or new files, deleted with the worktree.
 */
files: number, 
/**
 * Commits no remote branch has; they stay on the worktree's branch.
 */
unpushed: number, createdByM4code: boolean, 
/**
 * A running session in the folder, which has to leave before the worktree can go.
 */
running: WorktreeSession | null, };
