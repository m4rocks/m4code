// The protocol types: edited by hand, shared by the host and the client.
import type { ThreadStatus } from "./ThreadStatus";

/**
 * A session working in a worktree, as the worktree list names it.
 */
export type WorktreeSession = { id: string, title: string, status: ThreadStatus, };
