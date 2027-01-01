import type { Effect } from "effect";

import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Harness } from "@/protocol/Harness";
import type { Permission } from "@/protocol/Permission";
import type { SteeringMode } from "@/protocol/SteeringMode";

import type { Failure } from "../base/errors.ts";
import { at } from "../base/json.ts";
import type { AgentFiles } from "../platform/write-block.ts";
import type { SessionTools } from "../mcp/session.ts";
import type { AgentModel, Settings } from "../store/settings.ts";
import type { NoteField } from "./acp/elicitation.ts";
import type { Reopen } from "./acp/messages.ts";
import type { Capabilities } from "./capabilities.ts";
import type { Pool } from "./limits/pool.ts";
import type { Modes } from "./permission.ts";

/**
 * How m4code drives one harness: the parts that differ between the coding agents it runs, each through its own ACP
 * server. The core treats them alike and never asks which one it has. An adapter is plain data and functions, one
 * folder each; what it reads from disk or runs is an Effect.
 */
export interface Adapter {
  readonly harness: Harness;
  readonly name: string;
  readonly installer: Installer;
  /** ACP server name shown in error messages when listing models. */
  readonly serverName: string;
  /** The ACP server's program and arguments, or why it can't start. */
  readonly server: Effect.Effect<Server, Failure>;
  /** How a stored session opens again. */
  readonly reopen: Reopen;
  /** Only switch models to inspect effort options when selection is local to the probe session. */
  readonly probeEachModel: boolean;
  /** Whether the empty session opened only to list models should be deleted again. */
  readonly deleteModelSession: boolean;
  /** What a session of this harness starts with, besides m4code's own tools. */
  readonly prepare: (input: SessionInput) => Effect.Effect<SessionPlan, Failure>;
  /** What it writes outside a project, for a session that may write only in its own. */
  readonly files: (home: string) => AgentFiles;
  /** For an agent with a sandbox of its own, which macOS can't start inside m4code's: how it runs inside one. Null for the
   * others, which run there as they do anywhere. */
  readonly ownSandbox: OwnSandbox | null;
  /** The session plan of a process that runs inside the block, where it needs another one: Git Bash, and anything else on
   * MSYS, can't start inside Windows'. Absent for an agent that runs there as it does anywhere. */
  readonly inBlock?: (plan: SessionPlan) => SessionPlan;
  /** The plan with m4code's MCP server in it. `instructions` are the server's own, for an agent that needs them elsewhere. */
  readonly configureMcp: (
    tools: SessionTools,
    plan: SessionPlan,
    session: { readonly instructions: string; readonly cwd: string },
  ) => Effect.Effect<SessionPlan, Failure>;
  readonly launchArgs: (model: string | null) => readonly string[];
  readonly modes: Modes;
  /** Finds the agent's executable, given the path set in Settings for an adapter with `customPath`. */
  readonly discover: (configured: string | null) => Effect.Effect<string | null>;
  /** Whether Settings has a field for the executable's path. Such an executable is found before any session starts; the
   * others are found in the background. */
  readonly customPath: boolean;
  /** What listing models needs in the environment, given the executable. */
  readonly probeEnv: (executable: string | null) => Effect.Effect<Environment, Failure>;
  readonly configRoot: (home: string) => string;
  readonly globalSkills: (home: string) => string;
  readonly projectSkills: string;
  /** Slash commands, without the slash, that start an empty context, leaving no cache worth keeping. */
  readonly resetCommands: readonly string[];
  readonly worktree: WorktreeHooks;
  readonly protocol: ProtocolHooks;
  readonly signIn: SignIn;
  readonly usage: UsageSource | null;
  /** Readies a text-generation run, which answers with no tools: changes to its launch, and its session's `_meta`. */
  readonly textGeneration: (folder: string) => Effect.Effect<TextGenerationPlan, Failure>;
  /** `_meta` for the session opened only to list models and modes. */
  readonly probeSessionMeta: object | null;
  /** Whether skills are copied into its folders rather than linked, for an agent whose scan skips links. */
  readonly copiesSkills: boolean;
  /** The actions the core may take with this agent. */
  readonly capabilities: Capabilities;
  /** How this harness handles a message steered into a running turn. */
  readonly steering: SteeringMode;
  /** Whether active steering cancels in-flight tool calls. */
  readonly steeringInterruptsTools: boolean;
  /** Whether active steering accepts attachments; if false, attachments wait for the next prompt. */
  readonly steeringAcceptsAttachments: boolean;
  /** Sends `_m4code/steers_read` when it takes up what was steered. Without it, its next step stands for that. */
  readonly reportsSteersRead?: boolean;
  /** Shown in the composer when `steering` is `queueOnly`. */
  readonly steeringReason: string | null;
  /** Parts of m4code's MCP server its sessions and subagents never get. */
  readonly mcpOff: readonly string[];
  /** How long the agent waits for one of m4code's tools before cancelling the call; absent when long enough for any. */
  readonly toolTimeoutMs?: number;
  /** How this agent runs as a custom subagent; null for Claude, which hosts them. */
  readonly provider: Provider | null;
}

/** An ACP server's program and its arguments. */
export interface Server {
  readonly program: string;
  readonly args: readonly string[];
}

/** Variables in the order they are set. A later one wins. */
export type Environment = readonly (readonly [name: string, value: string])[];

export type Installer = "claude" | "antigravity" | { readonly npm: string } | { readonly uv: string };

export interface SessionInput {
  readonly cwd: string;
  readonly name: string | null;
  /** Whether a subagent may edit files; null for a session that is not one. */
  readonly childEdits: boolean | null;
  readonly settings: Settings;
  readonly executableOverride: string | null;
  readonly chrome: boolean;
  /** The parts of m4code's own tools this session does not get. */
  readonly off: readonly string[];
}

export interface SessionPlan {
  /** A permission policy the adapter requires before the first prompt. */
  readonly permission: Permission | null;
  /** Config choices to apply during setup and confirm before prompting. */
  readonly options: readonly (readonly [category: string, value: string])[];
  readonly env: Environment;
  readonly args: readonly string[];
  /** The session setup's `_meta`. */
  readonly meta: object | null;
  readonly mcpServers: readonly object[];
  /** Extra top-level fields for the session/new and session/load request, for an agent that takes them there rather
   * than in `_meta`. */
  readonly params?: object;
}

/** How an agent that sandboxes its own commands runs inside m4code's block, which then does that for it. */
export interface OwnSandbox {
  /** Its modes there. Read-only keeps the agent's own sandbox, so a read-only session gets no block around it. */
  readonly modes: Modes;
  /** What its process needs, given a folder it may leave files in. */
  readonly environment: (scratch: string) => Effect.Effect<Environment, Failure>;
}

export const EMPTY_PLAN: SessionPlan = { permission: null, options: [], env: [], args: [], meta: null, mcpServers: [] };

/** The plan with one variable set, replacing what it had. */
export function withEnv(plan: SessionPlan, name: string, value: string): SessionPlan {
  return { ...plan, env: [...plan.env.filter(([known]) => known !== name), [name, value]] };
}

export interface TextGenerationPlan {
  readonly env: Environment;
  readonly args: readonly string[];
  readonly meta: object | null;
}

/** Where an agent's usage limits come from. No reading costs tokens. */
export interface UsageSource {
  /** Reads the agent's limits, given the executable set in Settings when it needs one. */
  readonly read: (executable: string | null) => Effect.Effect<readonly Pool[], Failure>;
  /** How long a reading stays good before the host reads again; null means five minutes. */
  readonly everyMs: number | null;
  /** Whether the end of a turn asks again. */
  readonly afterTurn: boolean;
  /** For limits an account may not have at all: a reading with none drops the stored ones, and having none stored says
   * nothing about the account. */
  readonly optional?: boolean;
}

/** How the user signs in to an agent's CLI, and what m4code says when the agent is signed out. */
export interface SignIn {
  readonly program: string;
  /** The sign-in CLI, given the executable set in Settings. */
  readonly locate: (configured: string | null) => Effect.Effect<string | null>;
  readonly args: readonly string[];
  /** How the agent says whether it is signed in: its CLI's status command, or a reading that asks the agent itself. Null
   * for one whose sign-in cannot be read without asking the user. */
  readonly status: AuthStatus | null;
  /** The agent runs without a sign-in (free models, zero credentials): its status is still read and shown in Settings,
   * but it never marks the harness signed out and never blocks a message. */
  readonly optional?: boolean;
  /** Arguments to clear saved credentials before switching accounts; empty when it has none. */
  readonly logoutArgs: readonly string[];
  /** When an open session finds the agent signed out. */
  readonly sessionHint: string;
  /** When a one-shot run (listing models, a subagent's task) finds it signed out. */
  readonly runHint: string;
}

/**
 * How an agent says whether it is signed in: a command to run and how to read its answer, or a reading that asks the
 * agent itself, for one with no command that answers without asking the user. A read that cannot be had says unknown,
 * never signed out.
 */
export type AuthStatus =
  | { readonly args: readonly string[]; readonly read: (ok: boolean, stdout: string, stderr: string) => AuthReading }
  | { readonly ask: () => Effect.Effect<AuthReading, Failure> };

/** Whether a CLI is signed in, and as whom. Null where its answer does not say. */
export interface AuthReading {
  readonly authenticated: boolean | null;
  readonly account: string | null;
}

export const AUTH_UNKNOWN: AuthReading = { authenticated: null, account: null };
export const SIGNED_OUT: AuthReading = { authenticated: false, account: null };
export const signedInAs = (account: string | null): AuthReading => ({ authenticated: true, account });

/** The lines of both streams, for a CLI that writes its status to either. */
export const statusLines = (stdout: string, stderr: string): string[] => `${stdout}\n${stderr}`.split("\n").map((line) => line.trim());

/**
 * How an active-steering session executes a mid-turn steer, negotiated from `initialize`:
 * - `followUp`: at the next prompt boundary.
 * - `sessionSteering`: into the running turn via `_session/steering`.
 * - `prompt`: a concurrent `session/prompt` that supersedes the running one.
 * - `interruptRestart`: cancel the running turn and start the steered prompt at once.
 */
export type LiveSteering = "followUp" | "sessionSteering" | "prompt" | "interruptRestart";

export interface ProtocolHooks {
  /** Replies that decline a compact command even though ACP returns end_turn. */
  readonly compactRefusals: readonly string[];
  readonly ignoreUpdate: (update: unknown) => boolean;
  /** `clientCapabilities._meta` at `initialize`: the agent's own extensions the adapter asks for. */
  readonly clientMeta: object | null;
  /** A `session/update` in the words m4code reads, for an agent that says something its own way. Never changes its input. */
  readonly rewriteUpdate: (update: unknown) => unknown;
  /** The `session/update`s, for the session the agent was started for, that one of its own notifications stands for. */
  readonly extension: (method: string, params: unknown) => readonly unknown[];
  /** For a form field the agent offers to hold a typed answer to another field: that field, and the value the answered
   * field then takes. */
  readonly elicitationNote: NoteField;
  /** Fields for a session setup's `_meta`, given the agent's `initialize` reply and m4code's instructions: for an agent
   * that leaves MCP server instructions out of the model's context but takes text for its system prompt itself. */
  readonly sessionMeta: (initialized: unknown, instructions: string) => object | null;
  /** One of the options a new or reopened session reported to set before any other, or null. A refusal is only logged. */
  readonly startOption: (config: readonly ConfigOption[]) => { readonly id: string; readonly value: string } | null;
  /** How an active-steering session executes mid-turn steering, given the agent's `initialize` reply. */
  readonly liveSteering: (initialized: unknown) => LiveSteering;
  /** Whether the agent may start work with no prompt asking: agy resumes once a command it moved to the background is
   * done, and Claude Code starts turns on its own (a background task's report, a scheduled wakeup). */
  readonly worksUnprompted: boolean;
  /** Whether an update closes the step the agent was on, for an agent that works unprompted. */
  readonly closesStep: (update: unknown) => boolean;
  /** The agent's own request to rename its session, or null when it has none. */
  readonly renameMethod: string | null;
  /** Whether a title m4code settles from the first prompt is also sent to the agent, ahead of its own title
   * generation. Only an agent that opted in gets it; the others keep their own naming. */
  readonly renameFromPrompt: boolean;
  /** For an agent whose subagents run on after the call that started them: reads the id of the conversation it started
   * from the call's answer. Its later messages name that id. Null for the others. */
  readonly startedConversation: ((answer: string) => string | null) | null;
}

export const DEFAULT_PROTOCOL: ProtocolHooks = {
  compactRefusals: [],
  ignoreUpdate: () => false,
  clientMeta: null,
  rewriteUpdate: (update) => update,
  extension: () => [],
  elicitationNote: () => null,
  sessionMeta: () => null,
  startOption: () => null,
  liveSteering: () => "followUp",
  worksUnprompted: false,
  closesStep: (update) => at(update, "sessionUpdate") === "usage_update",
  renameMethod: null,
  renameFromPrompt: false,
  startedConversation: null,
};

export interface WorktreeHooks {
  /** Whether the agent's stored session with this id still opens after it moved to another folder. */
  readonly canResume: (sessionId: string) => Effect.Effect<boolean>;
  /** For an agent that moves into worktrees itself: after it did, the folder the session is in now, given the main
   * checkout. Null when the agent never does. */
  readonly followed: ((sessionId: string, mainCheckout: string) => Effect.Effect<string | null>) | null;
}

/** How an agent runs as a custom subagent and shows in the sidebar. */
export interface Provider {
  /** The ACP server: a program on the PATH and its arguments. */
  readonly program: string;
  readonly args: readonly string[];
  /** Where the installer puts `program` on Windows, under `%LOCALAPPDATA%`, for when it isn't on the PATH. */
  readonly windowsFallback: string | null;
  /** The failure when `program` can't be found. */
  readonly missing: string;
  /** Whether the agent can end its turn while a command runs on in the background, then carry on by itself once it
   * finishes, with no new prompt and no second stop reason. */
  readonly resumesAfterBackground: boolean;
}

/** Models and permission modes reported by a harness's ACP adapter. */
export interface HarnessCatalog {
  readonly models: readonly AgentModel[];
  readonly modes: readonly (readonly [id: string, name: string])[];
}
