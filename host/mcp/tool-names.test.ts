import { expect, it } from "vite-plus/test";

import { isNamedTool, isOwnTool, m4codeToolName } from "./tool-names.ts";

it.each(["m4code: set_model", "m4code_start_code_session", "mcp__m4code__read_code_session", "m4code.link_session", "Run mcp_m4code_workspace_context", "mcp_m4code.list_models", "mcp__m4code__delete_worktree"])(
  "knows %s as its own",
  (title) => expect(isOwnTool(title)).toBe(true),
);

it.each([
  "Bash rm -rf",
  "set_model",
  "m4code: set_models_everywhere",
  "other: list_models",
  "m4codex_set_model",
  "MCP Tool workspace_context",
  "Run mcp_other_workspace_context",
  "Run mcp_m4code_workspace_context && rm -rf build",
  "grep -rn mcp__m4code__set_model src && rm -rf build",
  "Edit `/x/m4code/show_visual.rs`",
  "echo m4code: set_model",
  // It runs shell commands, so it is never approved without asking.
  "m4code: run_check",
  "mcp__m4code__run_check",
  "mcp_m4code.run_check",
])("leaves %s to the user", (title) => expect(isOwnTool(title)).toBe(false));

it.each(["mcp__m4code__", "mcp_m4code.", "mcp_m4code_", "Run mcp_m4code_", "Run mcp_m4code.", "mcp.m4code.", "m4code: ", "m4code_", "m4code.", "m4code/", "m4code__"])(
  "takes the prefix %s off",
  (prefix) => {
    expect(m4codeToolName(`${prefix}delegate`)).toBe("delegate");
    expect(isNamedTool(`${prefix}delegate`, "delegate")).toBe(true);
  },
);

it("does not take a file or another program for a tool", () => {
  expect([m4codeToolName("m4code.rs"), m4codeToolName("m4code/src/main.rs"), m4codeToolName("mcp__m4code__"), m4codeToolName("mcp__m4code__a b")]).toEqual([null, null, null, null]);
  expect(m4codeToolName("mcp_m4code.run_check")).toBe("run_check");
  expect(isNamedTool("Bash delegate", "delegate")).toBe(false);
  expect(isOwnTool("m4code: delegate")).toBe(true);
  expect(isOwnTool("m4code: spawn_subagent")).toBe(false);
  expect(isOwnTool("m4code: ask_advisor")).toBe(false);
});
