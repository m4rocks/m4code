import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { SubagentTools } from "../agents/subagents.ts";
import { createBridge } from "../bridge/bridge.ts";
import { tempDir } from "../git/test-repo.ts";
import { vibe } from "../harness/vibe/adapter.ts";
import { Prompting } from "../session/prompting.ts";
import { canBlockWrites, NO_FILES } from "../platform/write-block.ts";
import { closeTestHosts, type TestHost, testHost } from "../test-host.ts";
import { projectBlock } from "../threads/project-only.ts";
import { configPath, writeConfig } from "./config.ts";
import { createMcp } from "./launch.ts";
import { MCP_FLAG } from "./server.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  vi.unstubAllEnvs();
  await closeTestHosts();
});

const support = (h: TestHost, map = false) =>
  createMcp(h.host, { subagents: { targets: () => ["codex"] }, architecture: { hasMap: () => Effect.succeed(map) } });

test("what could do nothing in a session is left out of it", async () => {
  const h = await testHost();
  const empty = tempDir();
  const project = tempDir();
  writeFileSync(join(project, "package.json"), "{}");
  const off = (permission: "read-only" | "auto" | null, folder = empty, map = false) =>
    Effect.runPromise(support(h, map).toolsOff({ thread: h.add({ permission }), folder, profile: "main", targets: [] }));
  expect(await off("auto")).toEqual(["list_devices", "set_session_device", "architecture", "lsp"]);
  expect(await off("read-only", empty, true)).toEqual(["list_devices", "set_session_device", "lsp", "check", "secrets"]);
  // With no permission of its own the default decides, and none at all asks.
  expect(h.host.settings.set([["new_session.permission_mode", "read-only"]], false)).toBe(null);
  expect(await off(null)).toContain("check");
  expect(await off(null)).toContain("secrets");
  h.host.db.upsertPeer({
    hostId: "p",
    hostName: "P",
    address: "http://p",
    token: "t",
    returnDeviceId: null,
    lastReachedAt: null,
    lastError: null,
  });
  expect(h.host.settings.set([["m4code_tools_off", ["sessions", "lsp"]]], false)).toBe(null);
  expect(await off("auto", project, true)).toEqual(["sessions", "lsp"]);
});

test("Vibe gets the guidance in its system prompt, outside the user's message", async () => {
  const h = await testHost({ adapters: { vibe: { mcpOff: vibe.mcpOff } } });
  const mcp = support(h);
  const thread = h.add({ harness: "vibe" });
  const request = { thread, folder: thread.cwd, profile: "main" as const, targets: ["codex" as const] };
  const off = await Effect.runPromise(mcp.toolsOff(request));
  const guidance = mcp.promptGuidance(off, "main", true);
  const prompting = new Prompting();
  const settings = { ...h.host.settings.current, disable_agent_attribution: false };
  for (const message of ["hello", "after compaction"]) {
    expect(prompting.prepare(message, vibe, guidance, settings, () => null).blocks).toEqual([{ type: "text", text: message }]);
    prompting.forgot();
  }
  expect(mcp.promptGuidance(off, "subagent", false)).toBeNull();
  const { instructions, server } = await Effect.runPromise(mcp.tools({ ...request, off }));
  // Kept in one file per text, so nothing of this session is in it.
  expect(instructions).not.toContain("workspace at session start");
  const worker = await Effect.runPromise(mcp.tools({ ...request, profile: "subagent", targets: [], off }));
  expect(worker.instructions).toContain("search_tool_functions");
  // Another tool list is another revision; the same one is not.
  const revision = async (more: string[]) => (await Effect.runPromise(mcp.tools({ ...request, off: [...off, ...more] }))).server.revision;
  expect(await revision([])).toBe(server.revision);
  expect(await revision(["update_progress"])).not.toBe(server.revision);
  expect(instructions).toContain("search_tool_functions");
  expect(instructions).toContain("vibe:worktree");
  expect(instructions).toContain("update_progress");
  expect(instructions).toContain(mcp.promptGuidance([], "main", true));
});

test.each(canBlockWrites() ? [false, true] : [false])("the helper a session is started with serves its tools and reaches the host (held to its project: %s)", async (projectOnly) => {
  const h = await testHost();
  const thread = h.add({ title: "Lead", ...(projectOnly ? { projectOnly } : {}) });
  const mcp = support(h);
  const request = { thread, folder: thread.cwd, profile: "main" as const, targets: ["codex" as const] };
  // A profile inherited from a parent agent must not stand in for this session's.
  vi.stubEnv("M4CODE_MCP_PROFILE", "readonly_worker");
  const off = await Effect.runPromise(mcp.toolsOff(request));
  const prepared = await Effect.runPromise(mcp.tools({ ...request, off }));
  const env = Object.fromEntries(prepared.server.env);
  expect(env).toMatchObject({
    M4CODE_RECORD: thread.id,
    M4CODE_MCP_PROFILE: "main",
    M4CODE_SUBAGENT_TARGETS: "codex",
    M4CODE_DATA_DIR: h.host.data,
    M4CODE_CONFIG_FILE: join(h.host.data, "bridge", "config", `${thread.id}.json`),
  });
  expect(prepared.server.args.at(-1)).toBe(MCP_FLAG);
  expect(mcp.subagentTargets("claude")).toEqual(["codex"]);

  const subagents = new SubagentTools(h.host);
  const bridge = createBridge(h.host, {
    subagents,
    worktrees: {
      describe: () => Effect.succeed("- main"),
      switchAfterTurn: () => Effect.succeed(""),
      deleteNamed: () => Effect.succeed(""),
    },
    architecture: { tool: () => Effect.succeed("") },
    lsp: { tool: () => Effect.succeed("") },
    usage: h.usage,
    transport: { request: () => Effect.die("no desktop") },
    peers: () => [],
  });
  const server = JSON.stringify(pathToFileURL(join(import.meta.dirname, "server.ts")).href);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* bridge.start;
        const block = projectOnly ? yield* projectBlock(h.host, tempDir(), NO_FILES) : null;
        const args = ["--input-type=module", "-e", `const { runMcp } = await import(${server}); process.exitCode = await runMcp();`];
        const asked = { program: process.execPath, args, env: { ...process.env, ...env, ...block?.env }, cwd: process.cwd() };
        const how = block === null ? asked : yield* block.wrap(asked);
        yield* Effect.promise(async () => {
          const child = spawn(how.program, how.args, { env: how.env, stdio: ["pipe", "pipe", "inherit"] });
          try {
            const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
            const ask = async (id: number, method: string, params: object = {}) => {
              child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
              return JSON.parse((await lines.next()).value as string) as { result: Record<string, unknown> };
            };
            expect((await ask(1, "initialize")).result["instructions"]).toBe(prepared.instructions);
            const listed = (await ask(2, "tools/list")).result["tools"] as { name: string }[];
            expect(listed.map((tool) => tool.name)).toContain("workspace_context");
            expect(listed.some((tool) => tool.name === "start_code_session")).toBe(!projectOnly);
            expect(prepared.instructions.includes("write only in its project folder")).toBe(projectOnly);
            const answered = await ask(3, "tools/call", { name: "list_code_sessions", arguments: {} });
            expect(JSON.stringify(answered.result)).toContain("Lead");
            expect(JSON.stringify(answered.result)).toContain("this session");
            const gone = new Promise((done) => child.once("exit", done));
            child.stdin.end();
            expect(await gone).toBe(0);
          } finally {
            child.kill();
          }
        });
      }),
    ),
  );
});

test("launch clears a stale config file from an earlier run", async () => {
  const h = await testHost();
  const thread = h.add({ title: "Lead" });
  const mcp = support(h);
  const request = { thread, folder: thread.cwd, profile: "main" as const, targets: ["codex" as const] };
  const file = configPath(h.host.data, thread.id);

  // A stale config from an earlier run exists.
  writeConfig(h.host.data, thread.id, { targets: ["claude"], off: ["sessions"] });
  expect(existsSync(file)).toBe(true);

  // Launching clears it so the fresh env is not overridden on the first poll.
  const off = await Effect.runPromise(mcp.toolsOff(request));
  await Effect.runPromise(mcp.tools({ ...request, off }));
  expect(existsSync(file)).toBe(false);
});
