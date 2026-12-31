import { describe, expect, it } from "vite-plus/test";
import { parseElicitation } from "../../acp/elicitation.ts";
import { claude } from "../adapter.ts";
import {
  alwaysAllowName,
  askUserQuestionToElicitation,
  buildSessionMetadata,
  commandsUpdate,
  elicitationReplyToAnswers,
  formatRateLimitEvent,
  formatUsageResponse,
  isUnauthenticatedAccount,
  listedModel,
  TaskPlanTracker,
  todoWriteToPlan,
  toolDiffContent,
  toolKind,
  toolLocations,
  toolMeta,
  toolResultContent,
  toolTitle,
  toPromptBlocks,
} from "./translate.ts";

describe("claude-sdk translation helpers", () => {
  it("spells out what an always-allow would allow, and says no more than it knows", () => {
    const rule = { type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "git push:*" }] } as const;
    expect(alwaysAllowName([{ ...rule, rules: [...rule.rules], destination: "localSettings" }])).toBe("Always allow commands starting with git push in this project");
    expect(alwaysAllowName([{ ...rule, rules: [{ toolName: "Bash", ruleContent: "npm test" }], destination: "session" }])).toBe("Always allow Bash(npm test) for this session");
    expect(alwaysAllowName([{ ...rule, rules: [{ toolName: "WebFetch" }], destination: "userSettings" }])).toBe("Always allow WebFetch in every project");
    expect(alwaysAllowName([
      { type: "setMode", mode: "acceptEdits", destination: "session" },
      { type: "addDirectories", directories: ["/tmp/out"], destination: "session" },
    ])).toBe("Always allow file edits for this session and access to /tmp/out for this session");
    // Part of it unclear is all of it unclear: a name that covers only some of the grant would mislead.
    expect(alwaysAllowName([{ ...rule, rules: [...rule.rules], destination: "session" }, { type: "setMode", mode: "bypassPermissions", destination: "session" }])).toBe("Always allow");
    expect(alwaysAllowName([{ ...rule, rules: [...rule.rules], behavior: "deny", destination: "session" }])).toBe("Always allow");
    expect(alwaysAllowName([])).toBe("Always allow");
  });

  it("converts ACP text, image and resource blocks into Anthropic prompt blocks", () => {
    const blocks = toPromptBlocks([
      { type: "text", text: "Check this image" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
      { type: "resource", resource: { uri: "file:///a.rs", text: "fn main() {}" } },
      { type: "resource_link", uri: "https://example.com", name: "Example" },
    ]);
    expect(blocks).toEqual([
      { type: "text", text: "Check this image" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } },
      { type: "text", text: "[file:///a.rs]\nfn main() {}" },
      { type: "text", text: "Example (https://example.com)" },
    ]);
  });

  it("maps tool names to ACP kinds, titles, locations, diffs and metadata", () => {
    expect(toolKind("Read")).toBe("read");
    expect(toolKind("Edit")).toBe("edit");
    expect(toolKind("Bash")).toBe("execute");
    expect(toolKind("Grep")).toBe("search");
    expect(toolKind("WebFetch")).toBe("fetch");
    expect(toolKind("EnterPlanMode")).toBe("switch_mode");
    expect(toolKind("mcp__m4code__list_models")).toBe("other");

    expect(toolTitle("Read", { file_path: "src/lib.rs" })).toBe("Read src/lib.rs");
    expect(toolTitle("Bash", { command: "cargo test", description: "Run tests" })).toBe("Run tests");
    expect(toolLocations("Read", { file_path: "src/lib.rs", offset: 12 })).toEqual([
      { path: "src/lib.rs", line: 12 },
    ]);
    expect(
      toolDiffContent("Edit", { file_path: "src/lib.rs", old_string: "a", new_string: "b" }),
    ).toEqual([{ type: "diff", path: "src/lib.rs", oldText: "a", newText: "b" }]);
    expect(toolMeta("mcp__m4code__list_models", {})).toEqual({
      claudeCode: { mcp: { server: "m4code", tool: "list_models" } },
    });
    expect(toolMeta("Agent", { subagent_type: "Explore", run_in_background: true })).toEqual({
      m4code: { subagent: "Explore", background: true },
    });
  });

  it("extracts text and image content from tool_result payloads", () => {
    const parsed = toolResultContent([
      { type: "text", text: "line 1" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
    expect(parsed.text).toBe("line 1");
    expect(parsed.items).toEqual([
      { type: "content", content: { type: "text", text: "line 1" } },
      { type: "content", content: { type: "image", mimeType: "image/png", data: "AAAA" } },
    ]);
  });

  it("translates TodoWrite into an ACP plan update", () => {
    expect(
      todoWriteToPlan({
        todos: [
          { content: "Write tests", status: "in_progress" },
          { content: "Ship it", status: "pending" },
        ],
      }),
    ).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Write tests", status: "in_progress" },
        { content: "Ship it", status: "pending" },
      ],
    });
  });

  it("translates TaskCreate, TaskUpdate, and TaskList into ACP plan updates", () => {
    const tracker = new TaskPlanTracker();

    // TaskCreate with structured tool_use_result
    tracker.onCreateInput("tc1", { subject: "Inspect code", description: "Read files" });
    expect(tracker.onCreateResult("tc1", { task: { id: "1", subject: "Inspect code" } }, undefined, false)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Inspect code", status: "pending" }],
    });

    // TaskCreate fallback parsing from text when tool_use_result is absent
    tracker.onCreateInput("tc2", { subject: "Run tests", description: "Verify" });
    expect(tracker.onCreateResult("tc2", undefined, "Task #2 created successfully: Run tests", false)).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Inspect code", status: "pending" },
        { content: "Run tests", status: "pending" },
      ],
    });

    // Failed TaskCreate is ignored
    tracker.onCreateInput("tc3", { subject: "Bad task", description: "Nope" });
    expect(tracker.onCreateResult("tc3", undefined, "Error", true)).toBeNull();

    // Failed TaskUpdate does not publish false progress
    tracker.onUpdateInput("tu-err", { taskId: "1", status: "completed" });
    expect(tracker.onUpdateResult("tu-err", true)).toBeNull();

    // TaskUpdate applies only on successful result, and owner-only updates emit nothing
    tracker.onUpdateInput("tu1", { taskId: "1", status: "in_progress" });
    expect(tracker.onUpdateResult("tu1", false)).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Inspect code", status: "in_progress" },
        { content: "Run tests", status: "pending" },
      ],
    });
    tracker.onUpdateInput("tu-noop", { taskId: "1", owner: "worker" });
    expect(tracker.onUpdateResult("tu-noop", false)).toBeNull();

    tracker.onUpdateInput("tu2", { taskId: "1", subject: "Inspect SDK code", status: "completed" });
    expect(tracker.onUpdateResult("tu2", false)).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Inspect SDK code", status: "completed" },
        { content: "Run tests", status: "pending" },
      ],
    });

    // TaskUpdate with status: "deleted" removes the task
    tracker.onUpdateInput("tu3", { taskId: "2", status: "deleted" });
    expect(tracker.onUpdateResult("tu3", false)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Inspect SDK code", status: "completed" }],
    });

    // Malformed TaskList preserves existing tasks
    tracker.onListInput("tl-bad");
    expect(tracker.onListResult("tl-bad", { tasks: [null] }, false)).toBeNull();

    // Valid TaskList syncs the whole list (and identical repeat emits nothing)
    const listPayload = {
      tasks: [
        { id: "5", subject: "Recovered step", status: "in_progress", blockedBy: [] },
        { id: "6", subject: "Next step", status: "pending", blockedBy: ["5"] },
      ],
    };
    tracker.onListInput("tl1");
    expect(tracker.onListResult("tl1", listPayload, false)).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Recovered step", status: "in_progress" },
        { content: "Next step", status: "pending" },
      ],
    });
    tracker.onListInput("tl2");
    expect(tracker.onListResult("tl2", listPayload, false)).toBeNull();

    // clear() invalidates any in-flight create/update/list results (e.g. after TodoWrite takes over)
    tracker.onCreateInput("stale-c", { subject: "Old task", description: "Old" });
    tracker.onUpdateInput("stale-u", { taskId: "5", status: "completed" });
    tracker.onListInput("stale-l");
    tracker.clear();
    expect(tracker.onCreateResult("stale-c", { task: { id: "9", subject: "Old task" } }, undefined, false)).toBeNull();
    expect(tracker.onUpdateResult("stale-u", false)).toBeNull();
    expect(tracker.onListResult("stale-l", listPayload, false)).toBeNull();
  });

  it("round-trips AskUserQuestion through ACP form elicitation", () => {
    const input = {
      questions: [
        {
          question: "Which target?",
          options: [
            { label: "Debug", description: "Fast build" },
            { label: "Release", description: "Optimized" },
          ],
          multiSelect: false,
        },
        {
          question: "Features?",
          options: [{ label: "A" }, { label: "B" }],
          multiSelect: true,
        },
      ],
    };
    const elicitation = askUserQuestionToElicitation("s1", input);
    expect(elicitation).toMatchObject({
      sessionId: "s1",
      mode: "form",
      message: "Claude has questions",
    });
    const properties = (elicitation as { requestedSchema: { properties: Record<string, unknown>; required: string[] } })
      .requestedSchema;
    expect(properties.properties).toMatchObject({
      q_0_other: { type: "string", title: "Other", _meta: { claude: { role: "user_note", questionId: "q_0" } } },
      q_1_other: { type: "string", title: "Other", _meta: { claude: { role: "user_note", questionId: "q_1" } } },
    });
    expect(properties.required).toEqual(["q_0", "q_1"]);
    const fields = parseElicitation(elicitation, claude.protocol.elicitationNote);
    expect(fields.map((field) => [field.field, field.note])).toEqual([
      ["q_0", { field: "q_0_other", value: null }],
      ["q_1", { field: "q_1_other", value: null }],
    ]);

    const answers = elicitationReplyToAnswers(input, {
      action: "accept",
      content: { q_0: "Release", q_1: ["A", "B"] },
    });
    expect(answers).toEqual({
      "Which target?": "Release",
      "Features?": "A, B",
    });
    expect(elicitationReplyToAnswers(input, { action: "cancel" })).toBeNull();
  });

  it("answers AskUserQuestion from a custom typed response", () => {
    const input = {
      questions: [
        { question: "Which target?", options: [{ label: "Debug" }], multiSelect: false },
        { question: "Features?", options: [{ label: "A" }, { label: "B" }], multiSelect: true },
      ],
    };
    // A custom answer overrides the options picked for a single-select question.
    expect(
      elicitationReplyToAnswers(input, {
        action: "accept",
        content: { q_0: "Debug", q_0_other: "  Something else  " },
      }),
    ).toEqual({ "Which target?": "Something else" });
    // A blank custom answer falls back to the option.
    expect(
      elicitationReplyToAnswers(input, {
        action: "accept",
        content: { q_0: "Debug", q_0_other: "   " },
      }),
    ).toEqual({ "Which target?": "Debug" });
    // A multi-select custom answer joins the picked options.
    expect(
      elicitationReplyToAnswers(input, {
        action: "accept",
        content: { q_1: ["A", "B"], q_1_other: "  C  " },
      }),
    ).toEqual({ "Features?": "A, B, C" });
    // A multi-select custom answer alone is an answer on its own.
    expect(
      elicitationReplyToAnswers(input, {
        action: "accept",
        content: { q_1_other: "Only custom" },
      }),
    ).toEqual({ "Features?": "Only custom" });
  });

  it("builds modes and configOptions from supported models", () => {
    const meta = buildSessionMetadata(
      [
        {
          value: "claude-opus-4-6",
          displayName: "Claude Opus 4.6",
          description: "Most capable",
          supportedEffortLevels: ["low", "medium", "high", "max"],
        },
      ],
      "claude-opus-4-6",
      "high",
      "auto",
    );
    expect(meta.modes.currentModeId).toBe("auto");
    expect(meta.configOptions.map((c) => c.category)).toEqual(["model", "thought_level", "mode"]);
    expect(meta.configOptions[0]).toMatchObject({
      id: "model",
      currentValue: "claude-opus-4-6",
      options: [{ value: "claude-opus-4-6", name: "Claude Opus 4.6" }],
    });
  });

  it("names the model by its listed alias when Claude reports the id it resolved to", () => {
    const model = (value: string, resolvedModel: string) => ({ value, resolvedModel, displayName: value, description: "", supportedEffortLevels: ["low", "high"] as ("low" | "high")[] });
    const models = [model("default", "claude-opus-5-6"), model("opus", "claude-opus-5-6"), model("best", "claude-opus-5-6"), model("sonnet", "claude-sonnet-5")];
    const { configOptions } = buildSessionMetadata(models, "claude-opus-5-6", "low", "auto");
    expect(configOptions[0]).toMatchObject({ currentValue: "opus" });
    expect(configOptions[1]).toMatchObject({ currentValue: "low", options: [{ value: "low" }, { value: "high" }] });
    // The alias the user picked stays, and an id nothing lists is left alone.
    expect(listedModel(models, "claude-opus-5-6", "best")).toBe("best");
    expect(listedModel(models, "claude-sonnet-5", "opus")).toBe("sonnet");
    expect(listedModel(models, "claude-old", "opus")).toBe("claude-old");
  });

  it("formats slash commands, rate limit events and usage responses", () => {
    expect(commandsUpdate([{ name: "compact", description: "Compact context", argumentHint: "" }])).toEqual({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "compact", description: "Compact context" }],
    });
    expect(
      formatRateLimitEvent({
        status: "allowed_warning",
        rateLimitType: "five_hour",
        utilization: 0.72,
        resetsAt: 1792659600,
      }),
    ).toEqual({
      kind: "five_hour",
      status: "allowed_warning",
      utilization: 0.72,
      resetsAt: 1792659600,
    });
    expect(
      formatUsageResponse({
        session: {
          total_cost_usd: 0,
          total_api_duration_ms: 0,
          total_duration_ms: 0,
          total_lines_added: 0,
          total_lines_removed: 0,
          model_usage: {},
        },
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 37, resets_at: "2026-12-09T18:00:00Z" },
          seven_day: { utilization: 81.5, resets_at: null },
        },
      } as never),
    ).toEqual({
      fiveHour: { utilization: 37, resetsAt: "2026-12-09T18:00:00Z" },
      sevenDay: { utilization: 81.5, resetsAt: null },
    });
  });

  it("detects signed-out first-party accounts while allowing API keys, OAuth and third-party providers", () => {
    expect(isUnauthenticatedAccount({ tokenSource: "none", apiProvider: "firstParty" })).toBe(true);
    expect(isUnauthenticatedAccount({ tokenSource: "none" })).toBe(true);
    expect(isUnauthenticatedAccount({ tokenSource: "none", apiKeySource: "none", apiProvider: "firstParty" })).toBe(
      true,
    );
    expect(
      isUnauthenticatedAccount({
        tokenSource: "claude.ai",
        apiKeySource: "ANTHROPIC_API_KEY",
        apiProvider: "firstParty",
      }),
    ).toBe(false);
    expect(isUnauthenticatedAccount({ tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY" })).toBe(false);
    expect(isUnauthenticatedAccount({ tokenSource: "none", email: "user@example.com" })).toBe(false);
    expect(isUnauthenticatedAccount({ tokenSource: "none", apiProvider: "bedrock" })).toBe(false);
    expect(isUnauthenticatedAccount({ tokenSource: "none", apiProvider: "vertex" })).toBe(false);
    expect(isUnauthenticatedAccount(undefined)).toBe(false);
  });
});
