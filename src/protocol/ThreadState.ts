// The protocol types: edited by hand, shared by the host and the client.
import type { AttachedGithub } from "./AttachedGithub";
import type { CacheUsage } from "./CacheUsage";
import type { Checkpoint } from "./Checkpoint";
import type { Command } from "./Command";
import type { ConfigOption } from "./ConfigOption";
import type { PendingRequest } from "./PendingRequest";
import type { PlanItem } from "./PlanItem";
import type { QueuedMessage } from "./QueuedMessage";
import type { TurnSpan } from "./TurnSpan";

/**
 * The parts of a live session that change as a whole and are cheap to resend.
 */
export type ThreadState = { plan: Array<PlanItem>, commands: Array<Command>, config: Array<ConfigOption>, modes: Array<[string, string]>, mode: string | null, cacheUsage: CacheUsage, pending: Array<PendingRequest>, queued: Array<QueuedMessage>, 
/**
 * When the running turn started, for the live elapsed timer.
 */
turnStartedAt: number | null, 
/**
 * Present when the estimated prompt cache window has passed.
 */
cacheExpired?: boolean, 
/**
 * Present when the session is large enough (>= 60k tokens) and its prompt cache has expired,
 * so starting fresh or switching agents pays no extra cache penalty.
 */
coldPivot?: boolean, checkpoints: Array<Checkpoint>, 
/**
 * When each turn ran, oldest first, for the "Worked for 42s" a finished turn folds under.
 */
turns: Array<TurnSpan>, 
/**
 * Config values the harness refused, in words.
 */
configErrors: Array<string>, 
/**
 * GitHub issues and pull requests attached to this session, oldest first.
 */
attachedGithub: Array<AttachedGithub>, 
/**
 * Ids of other sessions linked to this one, oldest first.
 */
linkedSessions: Array<string>, };
