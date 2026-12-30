import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "vite-plus/test";

import type { McpProfile } from "../session/ports.ts";
import { tempDir } from "../git/test-repo.ts";
import { HARNESSES } from "../store/wire.ts";
import { configPath, writeConfig } from "./config.ts";
import { allowedTools, isAvailable, MCP_ONLY, toolsOff } from "./features.ts";
import type { Answer } from "./files.ts";
import { promptGuidance, sessionInstructions } from "./instructions.ts";
import { type Launch, serve } from "./server.ts";
import { DELEGATION } from "./texts.ts";
import { isNamedTool, isOwnTool, m4codeToolName, PROGRESS_TOOL, UNASKED_TOOLS } from "./tool-names.ts";
import { allTools } from "./tools.ts";
import { workspace } from "./workspace.ts";

interface Reply {
  readonly id: unknown;
  readonly result?: {
    readonly isError?: boolean;
    readonly content?: readonly { readonly text: string }[];
    readonly tools?: readonly {
      readonly name: string;
      readonly inputSchema: { properties: Record<string, { enum?: string[] }> };
    }[];
    readonly instructions?: string;
    readonly protocolVersion?: string;
    readonly capabilities?: { readonly tools?: { readonly listChanged?: boolean } };
  };
  readonly error?: { readonly code: number };
}

const call = (id: number, name: string, args: unknown = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const initialize = { jsonrpc: "2.0", id: 0, method: "initialize" };

const launchOf = (rest: Partial<Launch> = {}): Launch => ({
  record: "s1",
  data: tempDir(),
  off: [],
  profile: "main",
  workspace: null,
  targets: null,
  configFile: null,
  ask: () => Promise.resolve({ ok: false, text: "no" }),
  ...rest,
});

/** Feeds `requests` to a server and answers its replies, in the order of their ids. */
async function talk(requests: readonly unknown[], rest: Partial<Launch> = {}): Promise<Reply[]> {
  const out: Reply[] = [];
  async function* lines() {
    for (const request of requests) yield typeof request === "string" ? request : JSON.stringify(request);
    // Lets the calls in flight finish before the input ends.
    await new Promise((done) => setTimeout(done, 20));
  }
  await serve(lines(), (line) => void out.push(JSON.parse(line) as Reply), launchOf(rest));
  return out.sort((a, b) => Number(a.id) - Number(b.id));
}
const said = (reply: Reply) => [reply.result?.isError, reply.result?.content?.[0]?.text];
const names = (reply: Reply) => reply.result?.tools?.map((tool) => tool.name) ?? [];
const instructions = (off: readonly string[], hasTargets: boolean, profile: McpProfile = "main") =>
  sessionInstructions(off, profile, hasTargets, null);
const never = () => Promise.reject(new Error("the call must not reach the host"));

test("delegation never falls back to agent CLIs", () => {
  for (const off of [[], ["prefer_own_tools"], ["sessions"], ["model"]]) {
    const text = instructions(off, true);
    expect(text).toContain("Never invoke another model through a CLI");
    expect(text.includes("m4code's `delegate` MCP tool")).toBe(!off.includes("sessions"));
    expect(instructions(off, false)).not.toContain("`delegate`");
  }
});

test("worktree guidance matches the tools there are, before discovery", () => {
  const text = promptGuidance([], "main", false);
  for (const words of ["switch_worktree", "git worktree add", "list_worktrees", "delete_worktree"]) expect(text).toContain(words);
  const switchOnly = promptGuidance(["list_worktrees"], "main", false);
  expect(switchOnly).toContain("switch_worktree");
  expect(switchOnly).not.toContain("list_worktrees");
  for (const off of ["sessions", "switch_worktree"]) expect(promptGuidance([off], "main", true)).not.toContain("switch_worktree");
  for (const off of ["sessions", "delete_worktree"]) expect(promptGuidance([off], "main", true)).not.toContain("delete_worktree");
});

// session.rs:3969
test("the first prompt routes delegation to m4code before any tool is discovered", () => {
  const guidance = promptGuidance([], "main", true);
  for (const words of ["delegate", "switch_worktree", "Markdown table", "json-render", "suggestions", "ask_user"]) {
    expect(guidance).toContain(words);
  }
});

test("skills are asked for in main and subagent sessions only", () => {
  for (const profile of ["main", "subagent"] as const) {
    expect(promptGuidance([], profile, false)).toContain("check your available skills");
    expect(promptGuidance([], profile, false)).toContain("over default harness");
  }
  expect(promptGuidance([], "readonly_worker", false)).not.toContain("check your available skills");
});

test("the first prompt and MCP instructions show how to embed screenshots", () => {
  for (const text of [promptGuidance([], "main", false), instructions([], true)]) {
    expect(text).toContain("![Settings on mobile](/Users/me/shots/settings.png)");
    expect(text).toContain("under the user's home folder");
    expect(text).toContain("/tmp");
  }
});

test("instructions ask for file links and generative UI", () => {
  for (const off of [[], ["prefer_own_tools"]]) {
    const text = instructions(off, true);
    for (const words of [" Links:", "Generative UI:", "open_file"]) {
      expect(text).toContain(words);
    }
  }
  expect(instructions(["prefer_own_tools"], true)).not.toContain("slash commands such as `/swarm`");
  expect(instructions([], true)).toContain("slash commands such as `/swarm`");
  expect(instructions(["list_devices"], true)).toContain("This session doesn't have list_devices.");
});

test("delegate is loaded upfront, and m4code's tools are preferred", () => {
  for (const off of [[], ["prefer_own_tools"]]) {
    const text = instructions(off, true);
    for (const words of [
      "Always prefer m4code's MCP tools",
      "Always prefer m4code's `delegate` MCP tool",
      "Always prefer run_check",
      "Always prefer lsp_diagnostics",
      "always prefer architecture_map",
    ]) {
      expect(text).toContain(words);
    }
  }
  const delegate = allTools(["claude"]).find((tool) => tool.name === "delegate");
  expect(delegate?._meta).toEqual({ "anthropic/alwaysLoad": true });
  expect(allTools(["claude"]).map((t) => t.name)).not.toContain("ask_advisor");
  expect(allTools(["claude"]).map((t) => t.name)).not.toContain("scout_context");
  expect(allTools(["claude"]).map((t) => t.name)).not.toContain("offload_fix");
});

test("update_progress is available to main sessions even with session tools off", async () => {
  const off = ["sessions", MCP_ONLY];
  const [started, listed] = await talk([initialize, list], { off });
  expect(started?.result?.instructions).toContain(PROGRESS_TOOL);
  expect(listed?.result?.tools?.find((tool) => tool.name === PROGRESS_TOOL)).toMatchObject({
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      required: ["items"],
      properties: {
        items: {
          type: "array", maxItems: 50,
          items: {
            required: ["text", "status"],
            properties: {
              text: { type: "string", minLength: 1, maxLength: 200 },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
          },
        },
      },
    },
  });
  expect(isOwnTool("mcp__m4code__update_progress")).toBe(true);
  for (const profile of ["subagent", "readonly_worker"] as const) {
    expect(isAvailable(off, profile, PROGRESS_TOOL, false)).toBe(false);
    expect(promptGuidance(off, profile, false)).not.toContain(PROGRESS_TOOL);
    expect(promptGuidance(off, profile, false)).toContain("must never reach you");
  }
  expect(promptGuidance([PROGRESS_TOOL], "main", false)).not.toContain(PROGRESS_TOOL);
});

test("m4code's own tools are known by the titles harnesses give them, and run_check is never one that runs unasked", () => {
  for (const title of [
    "m4code: set_model",
    "m4code_start_code_session",
    "mcp__m4code__read_code_session",
    "m4code.link_session",
    "Run mcp_m4code_workspace_context",
  ]) {
    expect(isOwnTool(title), title).toBe(true);
  }
  for (const title of [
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
    "m4code: run_check",
    "mcp__m4code__run_check",
    "mcp_m4code.run_check",
  ]) {
    expect(isOwnTool(title), title).toBe(false);
  }
  for (const prefix of ["mcp__m4code__", "mcp_m4code.", "mcp_m4code_", "Run mcp_m4code_", "m4code: ", "m4code/", "m4code__"]) {
    expect(m4codeToolName(`${prefix}delegate`), prefix).toBe("delegate");
    expect(isNamedTool(`${prefix}delegate`, "delegate")).toBe(true);
  }
  expect(isNamedTool("Bash delegate", "delegate")).toBe(false);
  expect(m4codeToolName("mcp_m4code.run_check")).toBe("run_check");
  expect(m4codeToolName("m4code.rs")).toBe(null);
  expect(m4codeToolName("m4code/src/main.rs")).toBe(null);
  expect(UNASKED_TOOLS).not.toContain("run_check");
  expect(allowedTools([]).join()).not.toContain("run_check");
});

test("a launch exposes its workspace and only the subagent targets it was given", async () => {
  const data = tempDir();
  const context = JSON.stringify(workspace(data, null));
  const replies = await talk([initialize, list, call(3, "workspace_context"), call(4, "delegate", { harness: "claude" })], {
    data,
    workspace: context,
    targets: ["codex"],
    ask: never,
  });
  const [started, listed, here, spawned] = replies as [Reply, Reply, Reply, Reply];
  expect(started.result?.instructions).toContain(DELEGATION);
  expect(started.result?.protocolVersion).toBe("2025-06-18");
  expect(started.result?.capabilities?.tools?.listChanged).toBe(true);
  const spawn = listed.result?.tools?.find((tool) => tool.name === "delegate");
  expect(spawn?.inputSchema.properties["harness"]?.enum).toEqual(["codex"]);
  expect(JSON.parse(here.result?.content?.[0]?.text ?? "")).toEqual(JSON.parse(context));
  expect(said(spawned)).toEqual([true, "Choose an enabled subagent adapter from the tool schema."]);
});

test("a session with no targets is offered nothing that needs one, and calling it is refused", async () => {
  const replies = await talk([list, call(2, "delegate", { harness: "codex" }), call(3, "ask_advisor", { question: "q" })], {
    targets: [],
    ask: never,
  });
  for (const tool of ["delegate", "ask_advisor", "scout_context", "offload_fix"]) {
    expect(names(replies[0]!)).not.toContain(tool);
  }
  expect(replies.slice(1).map(said)).toEqual([
    [true, "unknown tool"],
    [true, "unknown tool"],
  ]);
});

test("features that are off hide their tools and keep their calls from the host", async () => {
  const data = tempDir();
  const replies = await talk([call(1, "list_code_sessions", { id: "x" }), call(2, "link_session", { id: "x" })], {
    data,
    off: ["sessions"],
    ask: never,
  });
  for (const reply of replies) expect(said(reply)).toEqual([true, "unknown tool"]);
  expect(readdirSync(data)).toEqual([]);
  expect(allowedTools(["github", "sessions", "model"])).toEqual(
    [
      "update_progress",
      "ask_user",
      "ask_user_async",
      "run_as_admin",
      "run_with_secret",
      "architecture_map",
      "architecture_lookup",
      "lsp_diagnostics",
      "lsp_definition",
      "lsp_references",
      "lsp_symbols",
      "lsp_hover",
    ].map((tool) => `mcp__m4code__${tool}`),
  );
  expect(toolsOff(["sessions", "github"], ["ask_user", "github", "prefer_own_tools"])).toEqual([
    "github",
    "sessions",
    "ask_user",
    "prefer_own_tools",
  ]);
});

test("worker profiles get only what they may use, and calls outside it never reach the host", async () => {
  const run = async (profile: McpProfile, off: readonly string[] = []) => {
    const [started, listed] = (await talk([initialize, list], { profile, off })) as [Reply, Reply];
    return {
      names: names(listed),
      instructions: started.result?.instructions ?? "",
      size: JSON.stringify([started, listed]).length,
    };
  };
  const [main, sub, readOnly] = [await run("main"), await run("subagent"), await run("readonly_worker")];
  expect(main.names).toContain("start_code_session");
  expect(main.instructions).toContain("Generative UI:");
  expect(main.names).toContain("delegate");
  expect(main.instructions).toContain("delegate");
  expect(readOnly.names).not.toContain("delegate");
  expect(sub.size).toBeLessThan(main.size / 2);
  expect(sub.instructions).not.toContain("Generative UI:");
  expect(sub.names).toEqual(
    expect.arrayContaining(["lsp_diagnostics", "run_check", "read_code_session", "search_sessions", "architecture_map"]),
  );
  expect(readOnly.size).toBeLessThan(sub.size);
  expect(readOnly.instructions).not.toContain("Generative UI:");
  expect(readOnly.names).toEqual([
    "architecture_map",
    "architecture_lookup",
    "lsp_diagnostics",
    "lsp_definition",
    "lsp_references",
    "lsp_symbols",
    "lsp_hover",
  ]);
  // Every tool there is, called against a read-only worker and a subagent.
  const every = allTools(HARNESSES).map((tool) => tool.name);
  for (const profile of ["readonly_worker", "subagent"] as const) {
    const reached: string[] = [];
    const requests = every.map((tool, i) => call(i + 1, tool, { harness: "claude", id: "other" }));
    for (const request of requests) {
      await talk([request], { profile, ask: (tool) => (reached.push(tool), Promise.resolve({ ok: true, text: "" })) });
    }
    expect(reached).toEqual(every.filter((tool) => isAvailable([], profile, tool, true)));
    for (const tool of [
      "set_model",
      "send_session_message",
      "start_code_session",
      "close_session",
      "ask_user",
      "run_as_admin",
      "run_with_secret",
      "delegate",
    ]) {
      expect(reached).not.toContain(tool);
    }
  }
  expect(await run("main", ["list_devices", "architecture", "lsp"])).toSatisfy(
    (pruned: { names: string[]; instructions: string }) =>
      !pruned.names.some((name) => ["list_devices", "architecture_map", "lsp_hover"].includes(name)) &&
      !pruned.instructions.includes("architecture_map") &&
      !pruned.instructions.includes("lsp_diagnostics"),
  );
});

test("bad and self links are refused, and a good one is left for the host", async () => {
  const data = tempDir();
  const ids = ["abc-123", "", "../x", "s1", 5, "x".repeat(65)];
  const replies = await talk(
    ids.map((id, i) => call(i + 1, "link_session", { id })),
    { data, ask: never },
  );
  expect(replies.map((reply) => reply.result?.isError)).toEqual([false, true, true, true, true, true]);
  const [file, ...more] = readdirSync(join(data, "attach"));
  expect(more).toEqual([]);
  expect(file).toMatch(/^s1\..+\.jsonl$/);
  expect(readFileSync(join(data, "attach", file!), "utf8")).toBe('{"link":"abc-123"}\n');
  const [outside] = await talk([call(1, "unlink_session", { id: "a" })], { record: "" });
  expect(said(outside!)).toEqual([true, "not running inside m4code"]);
});

test("architecture tools answer through the host even with sessions off, and nothing attaches github", async () => {
  const replies = await talk([list, call(2, "architecture_lookup", { path: "src/a.rs" })], {
    off: ["sessions"],
    ask: (tool, args) => Promise.resolve({ ok: true, text: `${tool} ${JSON.stringify(args)}` }),
  });
  expect(names(replies[0]!)).toEqual(expect.arrayContaining(["architecture_map", "architecture_lookup"]));
  expect(names(replies[0]!).filter((name) => name.includes("github"))).toEqual([]);
  expect(said(replies[1]!)).toEqual([false, 'architecture_lookup {"path":"src/a.rs"}']);
});

test("protocol noise is ignored, unknown methods are refused and pings answered", async () => {
  const replies = await talk([
    "not json",
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 9, result: {} },
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 2, method: "resources/list" },
  ]);
  expect(replies.map((reply) => [reply.id, reply.error?.code, reply.result])).toEqual([
    [1, undefined, {}],
    [2, -32601, undefined],
  ]);
});

test("at most eight calls wait on the host, a cancelled one is stopped and unanswered, and the end stops the rest", async () => {
  const waiting: { signal: AbortSignal; answer: (answer: Answer) => void }[] = [];
  const out: Reply[] = [];
  let feed: (line: string | null) => void = () => undefined;
  const queue: (string | null)[] = [];
  async function* lines() {
    for (;;) {
      const line = queue.shift() ?? (await new Promise<string | null>((next) => (feed = next)));
      if (line === null) return;
      yield line;
    }
  }
  const push = async (line: unknown) => {
    feed(line === null ? null : JSON.stringify(line));
    await new Promise((done) => setTimeout(done, 5));
  };
  const serving = serve(
    lines(),
    (line) => void out.push(JSON.parse(line) as Reply),
    launchOf({
      ask: (_tool, _args, signal) =>
        new Promise<Answer>((answer) => {
          waiting.push({ signal, answer });
          signal.addEventListener("abort", () => answer({ ok: false, text: "given up" }));
        }),
    }),
  );
  await new Promise((done) => setTimeout(done, 5));
  for (let id = 1; id <= 9; id++) await push(call(id, "list_devices"));
  expect(waiting).toHaveLength(8);
  expect(out.map((reply) => [reply.id, said(reply)[1]])).toEqual([
    [9, "Too many concurrent m4code tool requests in flight; wait for one to finish."],
  ]);
  await push({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } });
  expect(waiting[2]?.signal.aborted).toBe(true);
  expect(waiting.filter((one) => one.signal.aborted)).toHaveLength(1);
  expect(out.map((reply) => reply.id)).toEqual([9]);
  waiting[0]!.answer({ ok: true, text: "one" });
  await push(call(10, "list_devices"));
  expect(waiting).toHaveLength(9);
  await push(null);
  await serving;
  expect(waiting.every((one) => one === waiting[0] || one.signal.aborted)).toBe(true);
  // What was still out when the input ended is answered; the cancelled call never is.
  expect(out.map((reply) => Number(reply.id)).sort((a, b) => a - b)).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10]);
});

test("the instructions a session is started with are the ones its server gives", async () => {
  const data = tempDir();
  writeFileSync(join(data, "keep"), "");
  const context = JSON.stringify(workspace(data, null));
  const [started] = await talk([initialize], { off: ["ask_user"], workspace: context, targets: [] });
  const expected = sessionInstructions(["ask_user"], "main", false, context);
  expect(started?.result?.instructions).toBe(expected);
  expect(expected).toContain("Your workspace at session start is");
  expect(expected).not.toContain("ask_user");
});

test("a pushed config updates the listed tools and sends list_changed, and a call uses the new targets", async () => {
  const data = tempDir();
  const file = configPath(data, "s1");
  const out: (Reply | { method: string })[] = [];
  let feed: (line: string | null) => void = () => undefined;
  const queue: (string | null)[] = [];
  async function* lines() {
    for (;;) {
      const line = queue.shift() ?? (await new Promise<string | null>((next) => (feed = next)));
      if (line === null) return;
      yield line;
    }
  }
  const push = async (line: unknown) => {
    feed(line === null ? null : JSON.stringify(line));
    await new Promise((done) => setTimeout(done, 5));
  };
  const serving = serve(
    lines(),
    (line) => {
      const parsed = JSON.parse(line) as Reply | { method: string };
      out.push(parsed);
    },
    launchOf({
      data,
      targets: ["claude"],
      configFile: file,
      ask: () => Promise.resolve({ ok: true, text: "spawned" }),
    }),
  );
  await new Promise((done) => setTimeout(done, 5));

  // The launch targets are what tools/list shows first.
  await push(list);
  await new Promise((done) => setTimeout(done, 10));
  const firstList = out.find((r) => "id" in r && r.id === 1) as Reply;
  const firstSpawn = firstList.result?.tools?.find((tool) => tool.name === "delegate");
  expect(firstSpawn?.inputSchema.properties["harness"]?.enum).toEqual(["claude"]);

  // The host pushes a config that adds vibe; the server picks it up on its next poll.
  writeConfig(data, "s1", { targets: ["claude", "vibe"], off: [] });
  await new Promise((done) => setTimeout(done, 700));

  // list_changed was sent, and a fresh tools/list shows the new enum.
  expect(out.some((r) => "method" in r && r.method === "notifications/tools/list_changed")).toBe(true);
  await push({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await new Promise((done) => setTimeout(done, 10));
  const secondList = out.find((r) => "id" in r && r.id === 2) as Reply;
  const secondSpawn = secondList.result?.tools?.find((tool) => tool.name === "delegate");
  expect(secondSpawn?.inputSchema.properties["harness"]?.enum).toEqual(["claude", "vibe"]);

  // A call with the new harness passes the server's own check and reaches the host.
  await push(call(3, "delegate", { harness: "vibe", prompt: "do it" }));
  await new Promise((done) => setTimeout(done, 10));
  const spawned = out.find((r) => "id" in r && r.id === 3) as Reply;
  expect(said(spawned)).toEqual([false, "spawned"]);

  await push(null);
  await serving;
});

test("a pushed config that turns tools off hides them and refuses their calls", async () => {
  const data = tempDir();
  const file = configPath(data, "s1");
  const out: (Reply | { method: string })[] = [];
  let feed: (line: string | null) => void = () => undefined;
  const queue: (string | null)[] = [];
  async function* lines() {
    for (;;) {
      const line = queue.shift() ?? (await new Promise<string | null>((next) => (feed = next)));
      if (line === null) return;
      yield line;
    }
  }
  const push = async (line: unknown) => {
    feed(line === null ? null : JSON.stringify(line));
    await new Promise((done) => setTimeout(done, 5));
  };
  const serving = serve(
    lines(),
    (line) => void out.push(JSON.parse(line) as Reply | { method: string }),
    launchOf({ data, targets: ["claude"], configFile: file, ask: () => Promise.resolve({ ok: true, text: "ok" }) }),
  );
  await new Promise((done) => setTimeout(done, 5));

  // Initially sessions tools are listed.
  await push(list);
  await new Promise((done) => setTimeout(done, 10));
  const firstList = out.find((r) => "id" in r && r.id === 1) as Reply;
  expect(names(firstList)).toContain("delegate");

  // The host pushes a config that turns the sessions group off.
  writeConfig(data, "s1", { targets: ["claude"], off: ["sessions"] });
  await new Promise((done) => setTimeout(done, 700));

  expect(out.some((r) => "method" in r && r.method === "notifications/tools/list_changed")).toBe(true);
  await push({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await new Promise((done) => setTimeout(done, 10));
  const secondList = out.find((r) => "id" in r && r.id === 2) as Reply;
  expect(names(secondList)).not.toContain("delegate");

  // A call to a now-hidden tool is refused by the server itself.
  await push(call(3, "delegate", { harness: "claude", prompt: "do it" }));
  await new Promise((done) => setTimeout(done, 10));
  const refused = out.find((r) => "id" in r && r.id === 3) as Reply;
  expect(said(refused)).toEqual([true, "unknown tool"]);

  await push(null);
  await serving;
});

test("a pushed config preserves session-specific off flags merged by the host", async () => {
  const data = tempDir();
  const file = configPath(data, "s1");
  const out: (Reply | { method: string })[] = [];
  let feed: (line: string | null) => void = () => undefined;
  const queue: (string | null)[] = [];
  async function* lines() {
    for (;;) {
      const line = queue.shift() ?? (await new Promise<string | null>((next) => (feed = next)));
      if (line === null) return;
      yield line;
    }
  }
  const push = async (line: unknown) => {
    feed(line === null ? null : JSON.stringify(line));
    await new Promise((done) => setTimeout(done, 5));
  };
  // Launch with check off (read-only session) and lsp off (no server).
  const serving = serve(
    lines(),
    (line) => void out.push(JSON.parse(line) as Reply | { method: string }),
    launchOf({ data, targets: ["claude"], off: ["check", "lsp"], configFile: file, ask: () => Promise.resolve({ ok: true, text: "ok" }) }),
  );
  await new Promise((done) => setTimeout(done, 5));

  await push(list);
  await new Promise((done) => setTimeout(done, 10));
  const firstList = out.find((r) => "id" in r && r.id === 1) as Reply;
  expect(names(firstList)).not.toContain("run_check");
  expect(names(firstList)).not.toContain("lsp_hover");

  // The host pushes a settings-only update: sessions off, but check and lsp must stay off too.
  // (The host merges stored session-specific flags before writing; here we write the merged result.)
  writeConfig(data, "s1", { targets: ["claude"], off: ["sessions", "check", "lsp"] });
  await new Promise((done) => setTimeout(done, 700));

  await push({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await new Promise((done) => setTimeout(done, 10));
  const secondList = out.find((r) => "id" in r && r.id === 2) as Reply;
  // Sessions tools are now hidden…
  expect(names(secondList)).not.toContain("delegate");
  // …and the session-specific flags are still honoured.
  expect(names(secondList)).not.toContain("run_check");
  expect(names(secondList)).not.toContain("lsp_hover");

  await push(null);
  await serving;
});
