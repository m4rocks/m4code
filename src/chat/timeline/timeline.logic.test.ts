import { describe, expect, it } from "vite-plus/test";

import type { ToolCall } from "@/protocol/ToolCall";

import { isM4codeToolCall, m4codeToolName, titleInCwd } from "./timeline.logic";

function toolCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: "tc-1",
    title: "",
    kind: "other",
    status: "Done",
    content: [],
    locations: [],
    subagent: null,
    ...overrides,
  };
}

describe("m4code MCP tool titles", () => {
  it("strips adapter prefixes across harnesses and humanizes the tool name", () => {
    const cases: [string, string][] = [
      ["mcp__m4code__ask_advisor", "Ask advisor"],
      ["mcp_m4code.ask_advisor", "Ask advisor"],
      ["mcp_m4code_workspace_context", "Workspace context"],
      ["Run mcp_m4code_list_models", "List models"],
      ["Run mcp_m4code.scout_context", "Scout context"],
      ["mcp.m4code.verify_diff", "Verify diff"],
      ["m4code: lsp_diagnostics", "LSP diagnostics"],
      ["m4code_read_code_session", "Read code session"],
      ["m4code.lsp_hover", "LSP hover"],
      ["m4code/run_check", "Run check"],
    ];

    for (const [title, expected] of cases) {
      const call = toolCall({ title });
      expect(isM4codeToolCall(call), title).toBe(true);
      expect(titleInCwd(call, "/repo"), title).toBe(expected);
    }
  });

  it("recognizes bare tool names when details.server is m4code", () => {
    const call = toolCall({
      title: "ask_advisor",
      details: {
        command: null,
        stdout: null,
        stderr: null,
        output: null,
        elapsed_ms: null,
        exit_code: null,
        terminal_running: false,
        end_line: null,
        server: "m4code",
        request: null,
        response: null,
      },
    });
    expect(isM4codeToolCall(call)).toBe(true);
    expect(m4codeToolName(call)).toBe("ask_advisor");
    expect(titleInCwd(call, null)).toBe("Ask advisor");
  });

  it("leaves non-m4code MCP tools and file paths alone", () => {
    const otherMcp = toolCall({ title: "mcp__github__list_issues" });
    expect(isM4codeToolCall(otherMcp)).toBe(false);
    expect(titleInCwd(otherMcp, "/repo")).toBe("mcp__github__list_issues");

    const fileRead = toolCall({ title: "m4code.rs", kind: "read" });
    expect(isM4codeToolCall(fileRead)).toBe(false);
    expect(titleInCwd(fileRead, "/repo")).toBe("m4code.rs");

    const nestedFile = toolCall({ title: "m4code/src/main.rs", kind: "read" });
    expect(isM4codeToolCall(nestedFile)).toBe(false);
    expect(titleInCwd(nestedFile, "/repo")).toBe("m4code/src/main.rs");
  });
});
