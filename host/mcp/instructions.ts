/** What the server tells the model at `initialize`, and what the first prompt repeats for agents that find tools late. */
import type { McpProfile } from "../session/ports.ts";
import { isOff, MCP_ONLY, PREFER_OWN_TOOLS, PROJECT_ONLY, SHORT_WAIT } from "./features.ts";
import * as words from "./texts.ts";
import { BRIDGE_TOOLS, PROGRESS_TOOL } from "./tool-names.ts";

/** Guidance for the first prompt. `hasTargets`: the session can start subagents. */
export function promptGuidance(off: readonly string[], profile: McpProfile, hasTargets: boolean): string {
  if (profile !== "main") {
    let text = words.MODEL_ROUTING + words.SECRETS;
    if (off.includes(PROJECT_ONLY)) text += words.PROJECT_ONLY_WRITES;
    if (profile === "subagent") text += words.SKILL_TRIGGERING;
    if (!isOff(off, "lsp_definition")) {
      text +=
        " Always prefer lsp_* tools (lsp_definition, lsp_references, lsp_diagnostics, lsp_symbols, lsp_hover) over reading whole files or grepping when locating symbols or checking errors.";
    }
    if (!isOff(off, "architecture_map")) {
      text += " Always prefer architecture_map and architecture_lookup to locate owning components before broad folder searches.";
    }
    if (profile === "subagent" && !isOff(off, "run_check")) {
      text += " Always prefer run_check over raw shell commands to run builds, linters, or tests with failure-focused output.";
    }
    if (profile === "readonly_worker") {
      text +=
        " You are read-only: m4code refuses every tool call that asks it for permission, and on some harnesses a refusal ends your turn, so do not retry a refused call. When you cannot read what you need, say so in your final message.";
    }
    return text;
  }
  let text = words.MODEL_ROUTING + words.PREFER_M4CODE + words.SKILL_TRIGGERING;
  if (!isOff(off, PROGRESS_TOOL)) text += words.PROGRESS_INSTRUCTIONS;
  if (!isOff(off, "ask_user")) text += off.includes(SHORT_WAIT) ? words.CHOICES_ASYNC : words.CHOICES;
  text += words.SECRETS;
  if (off.includes(PROJECT_ONLY)) text += words.PROJECT_ONLY_WRITES;
  if (!isOff(off, "run_with_secret")) text += words.WITH_SECRET;
  if (!isOff(off, "run_as_admin")) text += words.ADMIN;
  if (hasTargets && !isOff(off, "delegate")) text += words.DELEGATION;
  if (!isOff(off, "list_worktrees")) text += " Use list_worktrees to check the current worktree and find existing ones.";
  if (!isOff(off, "switch_worktree")) {
    text +=
      " When the user asks to work in another worktree or return to main, call m4code's switch_worktree before starting work there. It can create a new worktree by name. Running git worktree add or changing directories leaves this session behind. Switch only on request. After a successful switch, end your turn immediately. m4code resumes the task in the new folder.";
  }
  if (!isOff(off, "delete_worktree")) {
    text +=
      " When the user asks to delete a worktree, call m4code's delete_worktree instead of running git worktree remove, so m4code stops its sessions and moves them out first. Delete only on request, and pass discard only when the user agreed to lose the files it names.";
  }
  return `${text}\n\n${words.REPLIES}`;
}

/** The server's instructions: the opening, then the text of each feature that is not off. */
function instructions(off: readonly string[], profile: McpProfile, hasTargets: boolean): string {
  if (profile !== "main") return `You are a bounded worker session running inside m4code. ${promptGuidance(off, profile, false)}`;
  const intro = off.includes(PREFER_OWN_TOOLS) ? words.INTRO_KEEPING_NATIVE : words.INTRO;
  let text = `${intro} ${promptGuidance(off, profile, hasTargets)} ${words.FILE_LINK_INSTRUCTIONS}`;
  if (!isOff(off, "architecture_map")) {
    text +=
      " When the project has an architecture map, always prefer architecture_map and architecture_lookup to find owning components and dependencies before searching folders.";
  }
  if (!isOff(off, "lsp_definition")) {
    text +=
      " Always prefer lsp_diagnostics, lsp_definition, lsp_references, lsp_symbols and lsp_hover over reading whole files or grepping when inspecting types, callers, symbols or errors.";
  }
  if (!isOff(off, "run_check")) {
    text +=
      " Always prefer run_check over raw shell commands to execute builds, linters or tests and receive concise failure-focused output plus the full log path.";
  }
  text += words.GENERATIVE_UI_INSTRUCTIONS;
  if (!off.includes("model")) text += words.MODEL_INSTRUCTIONS;
  if (!off.includes("sessions")) {
    text += words.LINK_INSTRUCTIONS + words.BRIDGE_INSTRUCTIONS;
    if (hasTargets && !isOff(off, "delegate")) text += words.SUBAGENT_INSTRUCTIONS;
    const single = BRIDGE_TOOLS.filter((tool) => off.includes(tool));
    if (single.length > 0) text += ` This session doesn't have ${single.join(" or ")}.`;
  }
  if (!off.includes("ask_user")) text += off.includes(SHORT_WAIT) ? words.ASKING_ASYNC : words.ASKING;
  return text;
}

/** The instructions for the tools that are on, then the workspace the session started in (as JSON). */
export function sessionInstructions(
  off: readonly string[],
  profile: McpProfile,
  hasTargets: boolean,
  workspace: string | null,
): string {
  // These stand in Vibe's system prompt, in a file kept per text: only the guidance, and nothing about this one session.
  // The agent gets the workspace and individual tool details from the server on demand.
  if (off.includes(MCP_ONLY)) {
    const find = "First find mcp_m4code tools with search_tool_functions.";
    if (profile !== "main") return `${find} ${instructions(off, profile, hasTargets)}`;
    const worktree = isOff(off, "switch_worktree") ? "" : " Skip vibe:worktree.";
    return `${find}${worktree} ${promptGuidance(off, profile, hasTargets)}`;
  }
  const text = instructions(off, profile, hasTargets);
  if (workspace === null) return text;
  return `${text} Your workspace at session start is ${workspace}. Use workspace_context to check its current branch and worktree.`;
}
