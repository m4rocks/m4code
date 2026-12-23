// The protocol types: edited by hand, shared by the host and the client.
import type { WorktreeInfo } from "./WorktreeInfo";

/**
 * `worktrees.list`: the working trees of the repository that holds `cwd`, the main checkout first.
 */
export type WorktreeList = { mainCheckout: string, worktrees: Array<WorktreeInfo>, 
/**
 * Why no new worktree can be made here (no commits yet), or null.
 */
cannotCreate: string | null, 
/**
 * A free two-word name for a new worktree, such as `bright-fox`.
 */
suggestedName: string, };
