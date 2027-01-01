// The protocol types: edited by hand, shared by the host and the client.
import type { ContextUse } from "./ContextUse";
import type { Harness } from "./Harness";
import type { Permission } from "./Permission";
import type { ThreadStatus } from "./ThreadStatus";

export type ThreadSummary = { id: string, projectId: string | null, cwd: string, title: string, harness: Harness, model: string | null, effort: string | null, permission: Permission | null, status: ThreadStatus, 
/**
 * Why the status is `failed` or `limited`, in a sentence.
 */
statusReason: string | null, createdAt: number, lastActivity: number, lastVisitedAt: number | null, snoozedUntil: number | null, pinnedAt: number | null, closedAt: number | null, 
/**
 * A child session (a subagent or one an agent started) shows as a card in this thread, never in the list (D46).
 */
parentId: string | null, 
/**
 * A side chat is a second conversation beside `parent_id`, outside the inbox.
 */
side: boolean, worktree: string | null, tokens: number, costUsd: number | null, context: ContextUse | null, 
/**
 * Where the user dragged the session in the list: it sorts as if it had been created at this time (ms). `None`
 * keeps it at its creation time.
 */
position: number | null, 
/**
 * What a running session is doing right now (e.g. its active tool title or `"Thinking…"`), or what it asks while it
 * waits on the user. Cleared once idle.
 */
currentStep?: string, 
/**
 * While the host is asking a model for this session's title: the row still shows the provisional title cut from the
 * first prompt, and the client says so.
 */
titlePending?: boolean, 
/**
 * While `limited`: when the spent usage window resets, once that is known.
 */
limitResetsAt?: number, 
/**
 * While `limited`: the turn carries on by itself at that reset, by the setting or because the user asked for this one.
 */
resumes?: boolean, 
/**
 * True when this child thread is projected from a provider-native subagent rather than spawned by m4code.
 */
native: boolean, 
/**
 * True while its agent may write only in its project (and its own temporary and state folders), which the host's system
 * enforces. Absent when it may write anywhere its permission mode lets it.
 */
projectOnly?: boolean, };
