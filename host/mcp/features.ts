/**
 * Which of m4code's tools a session gets: the features the user switched off, the tools its adapter leaves out, and the
 * profile of a worker. The one place this is decided; the MCP server, the host and Claude Code's allow list all ask here.
 */
import type { McpProfile } from "../session/ports.ts";
import { FEATURES, type Feature } from "../store/settings.ts";
import {
  ARCHITECTURE_TOOLS,
  BRIDGE_TOOLS,
  CHECK_TOOLS,
  INTERACTIVE_TOOLS,
  LSP_TOOLS,
  MODEL_TOOLS,
  OWN_TOOLS,
  SECRET_TOOLS,
  SUBAGENT_TOOLS,
  UNASKED_TOOLS,
  WORKSPACE_TOOL,
} from "./tool-names.ts";

/**
 * An entry in a session's off list, not a tool: the instructions stop telling the agent to prefer m4code's tools over its
 * own swarm and workflow commands. An adapter turns it off for an agent whose terms point multi-agent work to those.
 */
export const PREFER_OWN_TOOLS = "prefer_own_tools";
/** Also an entry rather than a tool: the agent cancels a call it waits on too long, so it is not given `ask_user`. */
export const SHORT_WAIT = "short_tool_wait";
/** The agent gets compact instructions in its system prompt instead of an extra user text block. */
export const MCP_ONLY = "first_prompt_guidance";

/** Also an entry rather than a tool: the instructions say that writes outside the project are refused. */
export const PROJECT_ONLY = "project_only";

const GROUPS: readonly (readonly [group: string, tools: readonly string[]])[] = [
  ["ask_user", INTERACTIVE_TOOLS],
  ["secrets", SECRET_TOOLS],
  ["architecture", ARCHITECTURE_TOOLS],
  ["lsp", LSP_TOOLS],
  ["check", CHECK_TOOLS],
  ["model", MODEL_TOOLS],
  ["sessions", [...OWN_TOOLS, ...BRIDGE_TOOLS, ...SUBAGENT_TOOLS]],
];

/** Off as a whole group, or by its own name for an adapter that turns off a single tool. */
export const isOff = (off: readonly string[], tool: string): boolean =>
  off.includes(tool) || GROUPS.some(([group, tools]) => off.includes(group) && tools.includes(tool));

/**
 * What a session held to its project may not use: each has the host, or a session that isn't held, write elsewhere for it.
 * `run_check` stays, inside the same block, and its subagents are held like it.
 */
export const OUTSIDE_TOOLS: readonly string[] = [
  ...SECRET_TOOLS,
  "start_code_session",
  "send_session_message",
  "set_session_device",
  "switch_worktree",
  "delete_worktree",
];

/** What the server leaves out of a session: the features switched off, then what the adapter hides. */
export function toolsOff(features: readonly Feature[], extra: readonly string[]): string[] {
  const off: string[] = FEATURES.filter((feature) => features.includes(feature));
  return [...off, ...extra.filter((name) => !off.includes(name))];
}

/** What every read-only worker may call. */
const READ_ONLY: ReadonlySet<string> = new Set([...LSP_TOOLS, ...ARCHITECTURE_TOOLS, WORKSPACE_TOOL]);
/** An editing subagent also checks its work and reads how others went about theirs. */
const SUBAGENT: ReadonlySet<string> = new Set([...READ_ONLY, ...CHECK_TOOLS, "read_code_session", "search_sessions"]);

export function profileAllows(profile: McpProfile, tool: string): boolean {
  if (profile === "main") return true;
  return (profile === "subagent" ? SUBAGENT : READ_ONLY).has(tool);
}

/** Whether a session lists and may call `tool`. Starting another agent needs one to start. */
export const isAvailable = (off: readonly string[], profile: McpProfile, tool: string, hasTargets: boolean): boolean =>
  profileAllows(profile, tool) &&
  !isOff(off, tool) &&
  !(tool === "ask_user" && off.includes(SHORT_WAIT)) &&
  (hasTargets || tool !== "delegate");

/**
 * `mcp__<server>__<tool>` names Claude Code is told to run without asking. `run_check` is never among them: it executes
 * shell commands and honors the session's permission.
 */
export const allowedTools = (off: readonly string[]): string[] =>
  UNASKED_TOOLS.filter((tool) => !isOff(off, tool)).map((tool) => `mcp__m4code__${tool}`);
