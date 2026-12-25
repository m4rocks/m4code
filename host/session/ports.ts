import type { Effect, Scope } from "effect";

import type { Entry } from "@/protocol/Entry";
import type { Event } from "@/protocol/Event";
import type { Harness } from "@/protocol/Harness";
import type { NotifyKind } from "@/protocol/NotifyKind";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import type { Failure } from "../base/errors.ts";
import type { AgentEvent, Connection, Launch } from "../harness/acp/connection.ts";
import type { Adapter, Environment, Server } from "../harness/adapter.ts";
import type { PaceWindow, PeerUsage } from "../harness/limits/pace.ts";
import type { SessionTools } from "../mcp/session.ts";
import type { Db } from "../store/db.ts";
import type { UsageLimits } from "../store/limits.ts";
import type { Settings } from "../store/settings.ts";
import type { SessionHandle } from "./handle.ts";

/** Which of m4code's tools a session gets: all of them, those an editing subagent needs, or only the ones that read. */
export type McpProfile = "main" | "subagent" | "readonly_worker";

/** The stored profile. Unknown or malformed values fail closed to the most restricted one. */
export function parseProfile(stored: unknown): McpProfile {
  if (stored === undefined || stored === null) return "main";
  const name = typeof stored === "string" ? stored.trim() : "";
  return name === "main" || name === "subagent" ? name : "readonly_worker";
}

/**
 * Everything a session needs from the rest of the host. The session engine imports nothing else of it, so what it can
 * reach is all here, and a test can stand in for it.
 */
export interface SessionHost {
  /** Run something beside the session, on the host's own runtime: its clock, its log. */
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  readonly db: Db;
  readonly settings: () => Settings;
  readonly editSettings: (change: (settings: Settings) => void) => Failure | null;
  readonly adapter: (harness: Harness) => Adapter;

  readonly publishThread: (event: Event, threadId: string) => void;
  /** Send a thread's row as it now reads in the store. */
  readonly publishRow: (threadId: string) => void;
  /** Send the row of a thread that was just added. */
  readonly publishNew: (thread: ThreadSummary) => void;
  /** Send the state of a thread no session holds. */
  readonly publishStoredState: (threadId: string) => void;
  readonly notify: (threadId: string, title: string, body: string, kind: NotifyKind) => void;

  readonly setCurrentStep: (threadId: string, step: string | null) => void;
  readonly setLiveState: (threadId: string, state: ThreadState) => void;
  readonly setCacheDeadline: (threadId: string, deadline: number | null) => void;
  /** Name a thread from its first prompt, in the background. */
  readonly maybeTitle: (threadId: string, prompt: string) => void;
  readonly newThread: (folder: string, projectId: string | null, harness: Harness) => ThreadSummary;

  readonly sessions: SessionRegistry;
  readonly queue: QueueHolds;
  readonly launch: LaunchSupport;
  readonly github: GithubSupport;
  readonly subagents: SubagentSupport;
  readonly usage: UsageSupport;
  readonly insight: InsightSupport;
  readonly review: ReviewSupport;
  readonly workspace: WorkspaceSupport;
}

/** The sessions running now. */
export interface SessionRegistry {
  /** The thread's session, started when there is none. */
  readonly start: (threadId: string) => SessionHandle;
  /**
   * Forget a session that is ending. `last` closes its mailbox and keeps what was still in it, before anyone can be
   * handed this session or start the next one.
   */
  readonly retire: <R>(threadId: string, last: () => R) => R;
  /** Move the session to the harness its queued message names. */
  readonly startQueuedHandoff: (threadId: string, message: QueuedMessage) => void;
}

/** Deferred work (a queued handoff, a worktree switch) keeps a session's queue from sending until it is done. */
export interface QueueHolds {
  readonly held: (threadId: string) => boolean;
  readonly release: (threadId: string) => void;
  readonly clear: (threadId: string) => void;
  /** Where a message someone waits on began its turn. */
  readonly noteSend: (messageId: string, entryIndex: number) => void;
}

/** What starting an agent takes. */
export interface LaunchSupport {
  /** Start an agent's process and talk to it. */
  readonly connect: (how: Launch, emit: (event: AgentEvent) => void) => Effect.Effect<Connection, Failure, Scope.Scope>;
  /** The agent a dev or test host runs in place of every harness's own. */
  readonly overrideServer: () => Server | null;
  /** The environment an agent starts in, with the login shell's PATH. */
  readonly environment: (extra: Environment) => Effect.Effect<NodeJS.ProcessEnv>;
  readonly syncSkills: (harness: Harness) => void;
  /** Parts of m4code's tools switched off for this harness, plus those that could do nothing in this session. */
  readonly toolsOff: (request: ToolsRequest) => Effect.Effect<readonly string[]>;
  readonly tools: (request: ToolsRequest & { readonly off: readonly string[] }) => Effect.Effect<PreparedTools, Failure>;
  /** What the first prompt says about m4code's tools, for agents that find MCP tools late. */
  readonly promptGuidance: (off: readonly string[], profile: McpProfile, hasTargets: boolean) => string;
  /** Harnesses this session may start subagents on. */
  readonly subagentTargets: (harness: Harness) => readonly string[];
}

export interface ToolsRequest {
  readonly thread: ThreadSummary;
  readonly folder: string;
  readonly profile: McpProfile;
  readonly targets: readonly string[];
}

export interface PreparedTools {
  readonly server: SessionTools;
  /** The instructions the server gives when it starts. */
  readonly instructions: string;
}

export interface GithubSupport {
  /** Note the issues and pull requests a tool call or an answer names. */
  readonly observe: (threadId: string, folder: string, entry: Entry, commandFolder: string | null) => void;
  readonly mentions: (threadId: string, folder: string, text: string) => void;
  /** Whether a client shows the thread now. */
  readonly isViewed: (threadId: string) => boolean;
  /** Postpone automatic cleanup or closing until its viewers leave. */
  readonly defer: (threadId: string) => void;
  readonly refresh: () => void;
}

export interface SubagentSupport {
  /** Tell a running parent that its child waits for the user. */
  readonly notifyBlocked: (child: ThreadSummary, request: PendingRequest) => void;
  /** A queued "your subagent is blocked" whose request was answered meanwhile. */
  readonly isStaleNotice: (message: QueuedMessage) => boolean;
  /** Take every other report waiting in `queue` into `message`, when it is one itself. */
  readonly gatherReports: (message: QueuedMessage, queue: readonly QueuedMessage[]) => GatheredReports;
  /** A report is about to be steered in. False when it was taken back meanwhile. */
  readonly beginLive: (messageId: string) => boolean;
  /** A report could not be steered in and goes to the queue. False when it was taken back meanwhile. */
  readonly notLive: (messageId: string) => boolean;
  /** The agent took up a report that was steered into its turn. */
  readonly readLive: (messageId: string) => void;
  /** Whether a message is a subagent's report to this session. */
  readonly isReport: (message: QueuedMessage) => boolean;
}

export interface GatheredReports {
  readonly message: QueuedMessage;
  readonly queue: readonly QueuedMessage[];
  readonly taken: readonly string[];
}

export interface UsageSupport {
  readonly recordRateLimit: (harness: Harness, kind: string, utilization: number, resetsAt: number | null) => void;
  readonly limits: (harness: Harness, model: string | null) => UsageLimits;
  readonly paceWindows: (harness: Harness, model: string | null) => readonly PaceWindow[];
  /** What the other harnesses this one may start subagents on have left. */
  readonly peers: (harness: Harness, now: number) => readonly PeerUsage[];
  readonly refreshAfterTurn: (harness: Harness) => void;
  /** Do what the user chose for a session that ran into its limit. */
  readonly applyLimitPolicy: (threadId: string) => void;
}

/** One finished turn, for m4code's own statistics. */
export interface TurnRecord {
  readonly threadId: string;
  readonly from: number;
  readonly startedAt: number;
  readonly result: unknown;
  readonly kind: "turn" | "compact" | "handoff";
}

export interface InsightSupport {
  readonly record: (turn: TurnRecord) => void;
  /** Forget what was measured from this entry on. */
  readonly rewound: (threadId: string, length: number) => void;
  /** How long this session's prompt cache was seen to last, in minutes. */
  readonly measuredMinutes: (thread: ThreadSummary) => number | null;
  /** Whether this session could ask an advisor. */
  readonly canAdvise: (thread: ThreadSummary) => boolean;
}

/** A request to review: what the user asked for since the checkpoint `base`. */
export interface ReviewRequest {
  readonly thread: ThreadSummary;
  readonly folder: string;
  readonly base: string;
  readonly request: string;
  /** When the request began, which dates the checks that count. */
  readonly since: number;
  /** The session's own model, which an automatic choice passes over. */
  readonly model: string | null;
  /** The reviewer is at work, on this hidden session. */
  readonly started: (threadId: string, reviewer: string) => void;
}

/** What came of a review. `nothing` is a change not worth one, which is not mentioned. */
export type ReviewResult =
  | { readonly kind: "nothing" }
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "incomplete"; readonly reviewer: string | null; readonly reason: string }
  | { readonly kind: "approved"; readonly reviewer: string; readonly checksFailed: boolean }
  | { readonly kind: "changes"; readonly reviewer: string; readonly findings: string; readonly count: number; readonly followUp: string };

export type ReviewNews =
  | { readonly type: "started"; readonly threadId: string; readonly reviewer: string }
  | { readonly type: "done"; readonly result: ReviewResult };

export interface ReviewSupport {
  /** Whether this session's finished requests get a completion review. */
  readonly on: (thread: ThreadSummary) => boolean;
  /** What the agent is told while they do. */
  readonly rules: string;
  /** One review. Interrupting it stops the reviewer. */
  readonly run: (request: ReviewRequest) => Effect.Effect<ReviewResult>;
}

export interface WorkspaceSupport {
  /** Record the folder's files before a turn. The git ref that holds them, or null when there is nothing to record. */
  readonly checkpoint: (folder: string, threadId: string) => Effect.Effect<string | null>;
  readonly mainCheckout: (folder: string) => Effect.Effect<string | null>;
  readonly isSameFolder: (a: string, b: string) => boolean;
  /** The content block for an attachment: an image inline, anything else as a link to the file. */
  readonly attachment: (attachmentId: string, threadId: string) => Effect.Effect<object | null>;
  readonly cancelChecks: (threadId: string) => void;
  /** Whether a tool call of the session went on after it answered, and its result is still to come. */
  readonly worksInBackground?: (threadId: string) => boolean;
}
