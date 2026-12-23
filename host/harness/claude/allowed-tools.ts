/**
 * Claude Code is told which of m4code's tools run unasked, so a switched-off one must be left out. Belongs beside the
 * MCP server's own rule for this once that is ported (`mcp/mod.rs`, `is_off` and `feature_of`).
 */
import {
  ARCHITECTURE_TOOLS,
  ASYMMETRIC_TOOLS,
  BRIDGE_TOOLS,
  CHECK_TOOLS,
  INTERACTIVE_TOOLS,
  LSP_TOOLS,
  MODEL_TOOLS,
  OWN_TOOLS,
  SUBAGENT_TOOLS,
  UNASKED_TOOLS,
} from "../../mcp/tool-names.ts";

const FEATURES: readonly (readonly [feature: string, tools: readonly string[]])[] = [
  ["ask_user", INTERACTIVE_TOOLS],
  ["architecture", ARCHITECTURE_TOOLS],
  ["lsp", LSP_TOOLS],
  ["check", CHECK_TOOLS],
  ["model", MODEL_TOOLS],
  ["sessions", [...OWN_TOOLS, ...BRIDGE_TOOLS, ...SUBAGENT_TOOLS, ...ASYMMETRIC_TOOLS]],
];

/** Off as a whole feature, or by its own name for an adapter that turns off a single tool. */
const isOff = (off: readonly string[], tool: string): boolean =>
  off.includes(tool) || FEATURES.some(([feature, tools]) => off.includes(feature) && tools.includes(tool));

export const allowedTools = (off: readonly string[]): string[] =>
  UNASKED_TOOLS.filter((tool) => !isOff(off, tool)).map((tool) => `mcp__m4code__${tool}`);
