// The protocol types: edited by hand, shared by the host and the client.
import type { Harness } from "./Harness";
import type { Permission } from "./Permission";
import type { WorktreeBase } from "./WorktreeBase";

/**
 * `threads.create`.
 */
export type CreateThread = { cwd: string, harness: Harness | null, model: string | null, effort: string | null, permission: Permission | null, prompt: string | null, attachments: Array<string>, parentId: string | null, side: boolean, worktree: boolean, 
/**
 * An existing worktree of the project to start in (its folder name, or `main`), or the name for a new one, which
 * starts from `worktree_base`. Overrides `worktree`.
 */
worktreeName?: string, worktreeBase?: WorktreeBase, };
