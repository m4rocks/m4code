/** m4code's own MCP tools by group, and how each harness spells them in a tool call's title. */

/** Tools the model uses to tell m4code something about itself; none of them reads or starts another session. */
export const OWN_TOOLS = ["link_session", "unlink_session"] as const;

/** Reports the plan for multi-step work to the host, which shows it in the session's progress dock. */
export const PROGRESS_TOOL = "update_progress";

/** Tools that change this session's model; m4code answers them, whatever the harness. */
export const MODEL_TOOLS = ["list_models", "set_model"] as const;

/** Tools that delegate work to other agents. */
export const SUBAGENT_TOOLS = ["delegate", "delegate_list", "delegate_send", "delegate_wait", "delegate_stop"] as const;

/** Read-only host-owned LSP tools. */
export const LSP_TOOLS = ["lsp_diagnostics", "lsp_definition", "lsp_references", "lsp_symbols", "lsp_hover"] as const;

/** Runs shell commands, so it is never approved without asking: left out of `isOwnTool` and `allowedTools`. */
export const CHECK_TOOLS = ["run_check"] as const;

export const BRIDGE_TOOLS = [
  "list_devices",
  "list_code_sessions",
  "read_code_session",
  "search_sessions",
  "search_projects",
  "start_code_session",
  "send_session_message",
  "set_session_device",
  "close_session",
  "list_worktrees",
  "switch_worktree",
  "delete_worktree",
] as const;

/** Interactive UI tools, for every harness, including ones whose own question tool is not bridged over ACP. */
export const INTERACTIVE_TOOLS = ["ask_user", "ask_user_async"] as const;

/** Run a command with a password or key the user types, which the agent never gets. */
export const SECRET_TOOLS = ["run_as_admin", "run_with_secret"] as const;

/** Read-only tools over the project's architecture map, which m4code keeps for the Architecture pane. */
export const ARCHITECTURE_TOOLS = ["architecture_map", "architecture_lookup"] as const;

/** Answered by the MCP server itself, from what the launch told it. */
export const WORKSPACE_TOOL = "workspace_context";

/** Every tool of m4code's own that runs without asking, in the order they are allowed. */
export const UNASKED_TOOLS: readonly string[] = [
  ...OWN_TOOLS,
  PROGRESS_TOOL,
  ...MODEL_TOOLS,
  ...INTERACTIVE_TOOLS,
  ...SECRET_TOOLS,
  ...ARCHITECTURE_TOOLS,
  ...LSP_TOOLS,
  ...BRIDGE_TOOLS,
  ...SUBAGENT_TOOLS,
];

const unasked = new Set([...UNASKED_TOOLS, WORKSPACE_TOOL]);
const known = new Set([...unasked, ...CHECK_TOOLS]);

/** What harnesses put before the tool's name when they title a call to m4code's server. */
const TITLE_PREFIXES = ["mcp__m4code__", "Run mcp_m4code_", "Run mcp_m4code.", "mcp_m4code.", "mcp_m4code_", "mcp.m4code.", "m4code: "];
/** Prefixes that a file or a program named after m4code can have too. */
const AMBIGUOUS_PREFIXES = ["m4code__", "m4code_", "m4code.", "m4code/"];

/** The bare tool name from the title any harness gives a call to m4code's MCP server, or null for anything else. */
export function m4codeToolName(title: string): string | null {
  const name = title.trim();
  const prefix = TITLE_PREFIXES.find((start) => name.startsWith(start));
  if (prefix !== undefined) {
    const rest = name.slice(prefix.length);
    return /^[A-Za-z0-9_-]+$/.test(rest) ? rest : null;
  }
  const loose = AMBIGUOUS_PREFIXES.find((start) => name.startsWith(start));
  const rest = loose === undefined ? "" : name.slice(loose.length);
  return known.has(rest) ? rest : null;
}

/** What is left of `title` after each prefix it starts with. */
function namedTools(title: string): string[] {
  const name = title.trim();
  return [...TITLE_PREFIXES, ...AMBIGUOUS_PREFIXES].filter((start) => name.startsWith(start)).map((start) => name.slice(start.length));
}

/** Whether `title` names m4code's MCP tool `tool` (and nothing else), in any harness's title format. */
export function isNamedTool(title: string, tool: string): boolean {
  return namedTools(title).includes(tool);
}

/**
 * Whether a tool call's title is one of m4code's own tools and nothing else. Their permission prompts are answered yes:
 * the instructions already limit them to what the user asked for. The whole title must match, because a shell command or
 * a file path can contain the same words. Antigravity's `MCP Tool list_models`, for a server it loads lazily, names no
 * server and comes as `execute`, so it is left to the user.
 */
export function isOwnTool(title: string): boolean {
  return namedTools(title).some((name) => unasked.has(name));
}
