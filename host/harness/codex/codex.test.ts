import { spawnSync } from "node:child_process";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { failure } from "../../base/errors.ts";
import { invocation } from "../../platform/command.ts";
import { defaultSettings } from "../../store/settings.ts";
import { fakeProgram, scratch, scriptedAgent, throwawayHome } from "../test-kit.ts";
import { SOURCE_CONTROL_PREFERENCE } from "../thread/prompt.ts";
import { codex, mcpConfig, rewriteUpdate } from "./adapter.ts";
import { askAppServer, codexLimits, parseRpcResponse, readLoggedUsage } from "./limits.ts";
import { withoutLoginShell } from "../../platform/test-program.ts";

const folder = scratch("codex");
throwawayHome(() => folder("home"));

const run = Effect.runPromise;
const tools = { command: "/bin/m4code", args: ["--mcp-title"], env: [["M4CODE_RECORD", "r1"]] as const, revision: "1" };
const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const input = (childEdits: boolean | null) => ({
  cwd: ".",
  name: null,
  childEdits,
  settings: defaultSettings(),
  executableOverride: null,
  chrome: false,
  off: [],
});

describe("what codex-acp says its own way", () => {
  it("reads an MCP call and a spawned subagent as what they are", () => {
    const start = {
      sessionUpdate: "tool_call",
      toolCallId: "m",
      kind: "execute",
      title: "mcp.m4code.list_models",
      status: "in_progress",
      rawInput: { server: "m4code", tool: "list_models", arguments: {} },
      _meta: { is_mcp_tool_call: true },
    };
    const before = structuredClone(start);
    expect(rewriteUpdate(start)).toMatchObject({ kind: "other", title: "m4code: list_models", _meta: { m4code: { mcpServer: "m4code" } } });
    expect(start).toEqual(before);

    const spawn = {
      sessionUpdate: "tool_call",
      toolCallId: "s",
      kind: "other",
      title: "spawnAgent",
      rawInput: { prompt: "Review", senderThreadId: "t0", receiverThreadIds: [], agentsStates: {} },
    };
    expect(rewriteUpdate(spawn)).toHaveProperty("rawInput.subagent_type", "codex");

    const activity = {
      sessionUpdate: "tool_call",
      toolCallId: "act-1",
      kind: "other",
      title: "Start subagent weather",
      rawInput: { activityKind: "started", agentPath: "/root/weather", agentThreadId: "child-1" },
      _meta: { codex: { subagent: { activity: "started", path: "/root/weather", threadId: "child-1" } } },
    };
    expect(rewriteUpdate(activity)).toHaveProperty("rawInput.subagent_type", "codex");

    const shell = { sessionUpdate: "tool_call", toolCallId: "x", kind: "execute", title: "ls", rawInput: { command: "ls" } };
    expect(rewriteUpdate(shell)).toBe(shell);
    // A kind of subagent the agent already named stays.
    const named = { sessionUpdate: "tool_call", title: "spawnAgent", rawInput: { receiverThreadIds: [], subagent_type: "explorer" } };
    expect(rewriteUpdate(named)).toBe(named);
    // What it cannot add a field to is left as it is.
    const odd = { sessionUpdate: "tool_call", title: "x", rawInput: "text", _meta: { codex: { collaboration: { tool: "spawnAgent" } } } };
    expect(rewriteUpdate(odd)).toBe(odd);
    const noisy = { sessionUpdate: "tool_call", title: "mcp.s.t", rawInput: { server: "s", tool: "t" }, _meta: { m4code: 5 } };
    expect(rewriteUpdate(noisy)).toHaveProperty("_meta.m4code", { mcpServer: "s" });
  });

  it("reads a compaction call as the compaction notice", () => {
    const call = { sessionUpdate: "tool_call", toolCallId: "c", title: "Compact conversation", status: "in_progress" };
    expect(codex.protocol.rewriteUpdate(call)).toEqual({ sessionUpdate: "_m4code/compacting", toolCallId: "c" });
    const failed = { sessionUpdate: "tool_call_update", toolCallId: "c", title: "Compact conversation", status: "failed", rawOutput: "no" };
    expect(codex.protocol.rewriteUpdate(failed)).toEqual({ sessionUpdate: "_m4code/compacted", error: "no" });
  });

  it("leaves out the warning about resuming with another model", () => {
    const warning =
      "Warning: This session was recorded with model a but is resuming with b. Consider switching back to a as it may affect performance.";
    expect(codex.protocol.ignoreUpdate(chunk(`\n${warning}\n`))).toBe(true);
    expect(codex.protocol.ignoreUpdate(chunk("Warning: something else"))).toBe(false);
  });

  it("answers a question's note field with its question", () => {
    const schema = { _meta: { codex: { role: "user_note", questionId: "q1" } } };
    expect(codex.protocol.elicitationNote("q1_note", schema)).toEqual(["q1", "None of the above"]);
    expect(codex.protocol.elicitationNote("q1", { _meta: { codex: { questionId: "q1" } } })).toBeNull();
  });

  it("steers into the turn only when the server says it can", () => {
    expect(codex.protocol.liveSteering({ _meta: { steering: { supported: true } } })).toBe("sessionSteering");
    expect(codex.protocol.liveSteering({})).toBe("interruptRestart");
  });
});

describe("a Codex launch", () => {
  it("adds m4code's MCP server to the user's inline config", async () => {
    const config = JSON.parse(await run(mcpConfig('{"model":"x","mcp_servers":{"mine":{}}}', tools))) as unknown;
    expect(config).toEqual({
      model: "x",
      mcp_servers: {
        mine: {},
        m4code: { command: "/bin/m4code", args: ["--mcp-title"], env: { M4CODE_RECORD: "r1" }, required: true, tool_timeout_sec: 630 },
      },
    });
    expect(await run(mcpConfig("", tools))).toContain('"mcp_servers"');
    for (const bad of ["[]", "{nope"]) await expect(run(mcpConfig(bad, tools))).rejects.toThrow("CODEX_CONFIG must be a JSON object.");
    await expect(run(mcpConfig('{"mcp_servers":1}', tools))).rejects.toThrow("CODEX_CONFIG mcp_servers must be a JSON object.");
    process.env["CODEX_CONFIG"] = '{"a":1}';
    const plan = await run(codex.configureMcp(tools, await run(codex.prepare(input(false))), { instructions: "", cwd: "." }));
    expect(plan.env.map(([name]) => name)).toEqual(["INITIAL_AGENT_MODE", "CODEX_CONFIG"]);
    expect(plan.mcpServers).toEqual([]);
  });

  it("starts a read-only child read-only, and names the model to the server", async () => {
    expect((await run(codex.prepare(input(false)))).env).toEqual([["INITIAL_AGENT_MODE", "read-only"]]);
    expect((await run(codex.prepare(input(true)))).env).toEqual([]);
    expect(codex.launchArgs('gpt "5"')).toEqual(["-c", 'model="gpt \\"5\\""']);
    expect(codex.launchArgs(null)).toEqual([]);
  });

  it("puts the source-control preference in the system prompt only when Credit agents is off", async () => {
    expect((await run(codex.prepare(input(true)))).params).toBeUndefined();
    const off = { ...defaultSettings(), disable_agent_attribution: true };
    const plan = await run(codex.prepare({ ...input(true), settings: off }));
    expect(plan.params).toEqual({
      systemPrompt: { mode: "append", content: [{ type: "text", text: SOURCE_CONTROL_PREFERENCE.trimStart() }] },
    });
    // A read-only child keeps its mode and gets the preference too.
    const child = await run(codex.prepare({ ...input(false), settings: off }));
    expect(child.env).toEqual([["INITIAL_AGENT_MODE", "read-only"]]);
    expect(child.params).toBeDefined();
  });

  it("renames the session ahead of codex-acp's own title generation", () => {
    expect(codex.protocol.renameMethod).toBe("_session/rename");
    expect(codex.protocol.renameFromPrompt).toBe(true);
  });

  it("uses codex-acp when it is installed, else npx", async () => {
    withoutLoginShell();
    const bin = folder("bin");
    process.env["PATH"] = bin;
    expect(await run(codex.discover(null))).toBeNull();
    const cli = fakeProgram(bin, "codex", "");
    expect(await run(codex.discover(null))).toBeNull();
    const npx = fakeProgram(bin, "npx", "");
    expect((await run(codex.discover(null)))?.toLowerCase()).toBe(cli.toLowerCase());
    const viaNpx = await run(codex.server);
    expect([viaNpx.program.toLowerCase(), viaNpx.args.at(-1)]).toEqual([npx.toLowerCase(), "@agentclientprotocol/codex-acp@2.6.0"]);
    const acp = fakeProgram(bin, "codex-acp", "");
    expect((await run(codex.server)).args).toEqual([]);
    expect((await run(codex.discover(null)))?.toLowerCase()).toBe(acp.toLowerCase());
  });

  it("generates text with no tools", async () => {
    process.env["CODEX_CONFIG"] = '{"model":"m","features":{"apps":true,"other":true}}';
    const plan = await run(codex.textGeneration("."));
    expect(plan.env.map(([name]) => name)).toEqual(["CODEX_CONFIG", "INITIAL_AGENT_MODE"]);
    expect(JSON.parse(plan.env[0]![1])).toEqual({
      model: "m",
      web_search: "disabled",
      features: { apps: false, other: true, shell_tool: false, hooks: false, multi_agent: false },
    });
    process.env["CODEX_CONFIG"] = '{"features":3}';
    await expect(run(codex.textGeneration("."))).rejects.toThrow("Codex features configuration must be an object.");
    process.env["CODEX_CONFIG"] = "";
    expect((await run(codex.textGeneration("."))).env).toHaveLength(2);
  });
});

const READING =
  '{"timestamp":"2026-11-18T07:54:11.728Z","type":"event_msg","payload":{"type":"token_count","info":{},"rate_limits":{"limit_id":"codex","limit_name":null,"primary":{"used_percent":24.0,"window_minutes":300,"resets_at":1794999616},"secondary":{"used_percent":19.0,"window_minutes":10080,"resets_at":1795510335},"credits":{"has_credits":false,"unlimited":false,"balance":"0"},"plan_type":"plus"}}}';
const SEEN_AT = 1_794_988_451;

function writeLog(home: string, day: string, name: string, lines: string[], age = 0): string {
  const dir = join(home, "sessions", ...day.split("/"));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, lines.join("\n"));
  const at = new Date(Date.now() - age * 1000);
  utimesSync(path, at, at);
  return path;
}

const expected = {
  five_hour: { utilization: Math.fround(0.24), resets_at: 1794999616, seen_at: SEEN_AT },
  seven_day: { utilization: Math.fround(0.19), resets_at: 1795510335, seen_at: SEEN_AT },
};

describe("Codex's logs", () => {
  it("give the newest windows, ignoring null or other buckets", async () => {
    const home = folder();
    const without = '{"timestamp":"2026-11-18T08:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{},"rate_limits":null}}';
    const other = READING.replace('"limit_id":"codex"', '"limit_id":"codex_other"');
    writeLog(home, "2026/11/18", "rollout-a.jsonl", [READING, without, other, "not json"]);
    expect(await readLoggedUsage(home)).toEqual(expected);
  });

  it("look only at the last three days and the three newest logs", async () => {
    const home = folder();
    // Distinct write times: a fast file system can give files written in a row the same timestamp.
    writeLog(home, "2026/11/15", "old.jsonl", [READING], 600);
    for (const [day, age] of [["16", 500], ["17", 450], ["18", 400]] as const) writeLog(home, `2026/11/${day}`, "a.jsonl", ["{}"], age);
    expect(await readLoggedUsage(home)).toBeNull();
    writeLog(home, "2026/11/16", "fourth.jsonl", [READING], 550);
    for (const [name, age] of [["b", 340], ["c", 320], ["d", 300]] as const) writeLog(home, "2026/11/18", `${name}.jsonl`, ["{}"], age);
    expect(await readLoggedUsage(home)).toBeNull();
    writeLog(home, "2026/11/17", "new.jsonl", [READING.replace("24.0", "124.0")]);
    expect((await readLoggedUsage(home))?.five_hour?.utilization).toBe(1);
  });

  it("are read again only once written, and only their end when large", async () => {
    const home = folder();
    const path = writeLog(home, "2026/11/18", "a.jsonl", [READING], 100);
    const first = await readLoggedUsage(home);
    expect(await readLoggedUsage(home)).toBe(first);
    const at = (age: number) => new Date(Date.now() - age * 1000);
    writeFileSync(path, `${READING}\n${"x".repeat(1_000_000)}\n`);
    utimesSync(path, at(50), at(50));
    expect(await readLoggedUsage(home)).toBeNull();
    writeFileSync(path, `${"x".repeat(1_000_000)}\n${READING}\n`);
    // Same length as the last write, so give it a distinct timestamp rather than one Windows' coarse clock may repeat.
    utimesSync(path, at(10), at(10));
    expect(await readLoggedUsage(home)).toEqual(expected);
  });
});

describe("the app server's answer", () => {
  it("is read by window length, from the plan's bucket", () => {
    const window = (usedPercent: number, windowDurationMins: number, resetsAt: number) => ({ usedPercent, windowDurationMins, resetsAt });
    const result = { rateLimits: { limitId: "codex", primary: window(31, 300, 1795000000), secondary: window(14, 10080, 1795500000) } };
    expect(parseRpcResponse(result, 1000)).toEqual({
      five_hour: { utilization: Math.fround(0.31), resets_at: 1795000000, seen_at: 1000 },
      seven_day: { utilization: Math.fround(0.14), resets_at: 1795500000, seen_at: 1000 },
    });
    expect(parseRpcResponse({ rateLimits: { limitId: "codex_other", primary: { usedPercent: 50 } } }, 1000)).toBeNull();
    const byId = { rateLimits: { limitId: "codex_other", primary: { usedPercent: 50 } }, rateLimitsByLimitId: { codex: { primary: { usedPercent: 10, resetsAt: 0 } } } };
    expect(parseRpcResponse(byId, 1)?.five_hour).toEqual({ utilization: Math.fround(0.1), resets_at: null, seen_at: 1 });
    expect(parseRpcResponse({}, 1)).toBeNull();
  });

  const server = (replies: string) => {
    const agent = scriptedAgent(folder(), replies);
    return askAppServer(agent.program, agent.args, folder());
  };

  it("is asked for over its own protocol", { timeout: 30_000 }, async () => {
    const usage = await run(
      server(`{ initialize: { result: {} }, "account/rateLimits/read": { result: { rateLimits: { primary: { usedPercent: 50 } } } } }`),
    );
    expect(usage.five_hour?.utilization).toBe(0.5);
    await expect(
      run(server(`{ initialize: { result: {} }, "account/rateLimits/read": { error: { code: -1, message: "not logged in" } } }`)),
    ).rejects.toThrow("codex rate limits read failed: not logged in");
    await expect(run(server(`{ initialize: () => process.exit(1) }`))).rejects.toThrow("codex app-server did not answer");
    await expect(run(server(`{ initialize: { result: {} }, "account/rateLimits/read": { result: {} } }`))).rejects.toThrow(
      "Codex returned no usage limits",
    );
  });

  it("falls back to the logs, but not for a signed-out account", async () => {
    writeLog(process.env["CODEX_HOME"]!, "2026/11/18", "a.jsonl", [READING]);
    const failing = (why: string) => codexLimits(Effect.fail(failure(why)));
    expect(await run(failing("codex app-server did not answer"))).toEqual(expected);
    await expect(run(failing("codex rate limits read failed: not logged in"))).rejects.toThrow("not logged in");
    process.env["CODEX_HOME"] = folder("none");
    await expect(run(failing("codex CLI was not found on PATH"))).rejects.toThrow("codex CLI was not found on PATH");
  });
});

it("reads a sign-in status in each CLI's own words, and says nothing it cannot read", () => {
  const status = codex.signIn.status;
  if (status === null || !("read" in status)) throw new Error("codex's sign-in status runs a command");
  const read = status.read;
  expect(read(true, "Logged in using ChatGPT\n", "")).toEqual({ authenticated: true, account: "ChatGPT" });
  expect(read(false, "", "Not logged in")).toEqual({ authenticated: false, account: null });
  expect(read(false, "", "Permission denied")).toEqual({ authenticated: null, account: null });
  expect(read(true, "Warning: config", "Logged in using ChatGPT")).toEqual({ authenticated: true, account: "ChatGPT" });
});

describe("Codex inside the write block", () => {
  it("starts through a script that turns its own sandbox off and passes the rest on", async () => {
    const bin = folder("bin with space");
    process.env["CODEX_PATH"] = fakeProgram(bin, "codex", "console.log(JSON.stringify(process.argv.slice(2)))");
    const env = Object.fromEntries(await run(codex.ownSandbox!.environment(folder("scratch"))));
    const how = invocation(env["CODEX_PATH"]!, ["app-server", "-c", "model=m"]);
    const out = spawnSync(how.file, how.args, { encoding: "utf8", windowsVerbatimArguments: how.verbatim }).stdout;
    expect(JSON.parse(out)).toEqual([
      "-c",
      "default_permissions='m4code'",
      "-c",
      "permissions.m4code.filesystem={':root'='write'}",
      "-c",
      "permissions.m4code.network={enabled=true}",
      "-c",
      "approval_policy='on-request'",
      "-c",
      "approvals_reviewer='auto_review'",
      "app-server",
      "-c",
      "model=m",
    ]);
  });
});
