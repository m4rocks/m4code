// The protocol types: edited by hand, shared by the host and the client.
import type { Harness } from "./Harness";
import type { Permission } from "./Permission";
import type { WorktreeBase } from "./WorktreeBase";

/**
 * `threads.create`.
 */
export type CreateThread = {
/**
 * The folder to work in. Null starts a session with no project, in a scratch folder of its own.
 */
cwd: string | null, harness: Harness | null, model: string | null, effort: string | null, permission: Permission | null, prompt: string | null, attachments: Array<string>, parentId: string | null, side: boolean, worktree: boolean,
/**
 * An existing worktree of the project to start in (its folder name, or `main`), or the name for a new one, which
 * starts from `worktree_base`. Overrides `worktree`.
 */
worktreeName?: string, worktreeBase?: WorktreeBase,
/**
 * Set by a durable client outbox so a replay after a drop returns the first result instead of creating twice.
 */
commandId?: string, };
