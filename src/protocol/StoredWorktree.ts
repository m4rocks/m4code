// The protocol types: edited by hand, shared by the host and the client.
import type { WorktreeSession } from "./WorktreeSession";

/**
 * A worktree folder in m4code's data folder, for Settings.
 */
export type StoredWorktree = { folder: string, name: string, 
/**
 * The repository's main checkout; null when it is gone or git no longer lists the folder.
 */
mainCheckout: string | null, branch: string | null, sessions: Array<WorktreeSession>, };
