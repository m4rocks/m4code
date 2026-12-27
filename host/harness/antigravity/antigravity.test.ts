import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { defaultSettings } from "../../store/settings.ts";
import { fakeProgram, scratch, throwawayHome, WINDOWS } from "../test-kit.ts";
import { antigravity, spawnedSubagentId } from "./adapter.ts";
import { loginHasStatus, parseUsage, readLimits, versionHasUsage } from "./limits.ts";
import { decision, DENIED, type HookCommand, hookScript, prepareReadOnly, prepareTextGeneration, runHook } from "./read-only.ts";

const folder = scratch("antigravity");
throwawayHome(() => folder("home"));
const run = Effect.runPromise;

const SCRIPT = WINDOWS ? "read-only-hook.cmd" : "read-only-hook.sh";

/** Runs a hook script as agy does, with a payload on its input. */
function runScript(script: string, payload = "", env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; out: string }> {
  return new Promise((done, failed) => {
    const child = WINDOWS
      ? spawn("cmd.exe", ["/d", "/s", "/c", `""${script}""`], { windowsVerbatimArguments: true, windowsHide: true, env })
      : spawn(script, [], { env });
    let out = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.once("error", failed);
    child.once("close", (code) => done({ code, out: out.trim() }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(payload);
  });
}

const payload = (tool: string) =>
  JSON.stringify({ hookEventName: "PreToolUse", toolCall: { id: "c1", name: tool, args: {} }, cwd: "/work" });

/** The real check, run by this Node, from a script in `dir`. */
function realCheck(dir: string): HookCommand {
  const script = join(dir, "check.mjs");
  writeFileSync(
    script,
    `import { runHook } from ${JSON.stringify(new URL("./read-only.ts", import.meta.url).href)};
if (process.env.ELECTRON_RUN_AS_NODE === "1" && process.argv.includes("--read-only-hook")) await runHook();
`,
  );
  return { program: process.execPath, args: [script, "--acp", "--read-only-hook"], env: { ELECTRON_RUN_AS_NODE: "1" } };
}

const inline = (dir: string, code: string): HookCommand => {
  const script = join(dir, "check.mjs");
  writeFileSync(script, code);
  return { program: process.execPath, args: [script], env: {} };
};

async function answerOf(command: HookCommand, tool: string, dir: string) {
  const script = join(prepareReadOnly(dir, command), "config", SCRIPT);
  const done = await runScript(script, payload(tool));
  expect(done.code).toBe(0);
  return JSON.parse(done.out) as { decision: string; reason?: string };
}

describe("the read-only check", () => {
  it("allows only reading tools", () => {
    for (const tool of ["read_file", "grep_search", "list_dir"]) expect(decision(payload(tool)).decision).toBe("allow");
    for (const tool of ["write_file", "run_command", "replace_file_content", "delete_file", "some_future_tool"]) {
      expect(decision(payload(tool)).decision).toBe("deny");
    }
    for (const bad of ["not json", "{}", '{"toolCall":{"name":5}}']) expect(decision(bad)).toEqual({ decision: "deny", reason: DENIED });
  });

  it("allows m4code's own reading tools and not its others", () => {
    for (const [name, answer] of [
      ["mcp_m4code_lsp_definition", "allow"],
      ["mcp__m4code__architecture_map", "allow"],
      ["m4code_workspace_context", "allow"],
      ["mcp__m4code__run_check", "deny"],
      ["mcp__other__lsp_definition", "deny"],
    ] as const) {
      expect([name, decision(payload(name)).decision]).toEqual([name, answer]);
    }
  });

  it("answers one payload on its input with one line", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk) => (written += String(chunk)));
    input.end(payload("read_file"));
    await runHook(input, output);
    expect(written).toBe('{"decision":"allow"}\n');
  });
});

describe("the hook script", () => {
  it("runs the check, in paths cmd could misread", { timeout: 60_000 }, async () => {
    // The check's own path may hold anything. The hook's goes to cmd on a command line, where a `%NAME%` is beyond help.
    const check = folder("a b %TEMP% é & (x)^!");
    const gemini = folder("data é & (x) b");
    expect(await answerOf(realCheck(check), "read_file", gemini)).toEqual({ decision: "allow" });
    expect(await answerOf(realCheck(check), "write_to_file", gemini)).toEqual({ decision: "deny", reason: DENIED });
  });

  it("denies when the check cannot start", { timeout: 60_000 }, async () => {
    const dir = folder();
    const gone = { program: join(dir, "gone"), args: ["--acp"], env: {} };
    expect(await answerOf(gone, "read_file", dir)).toEqual({ decision: "deny", reason: DENIED });
  });

  it("denies when the check crashes, or ends without an answer", { timeout: 60_000 }, async () => {
    for (const code of ["process.exit(1)", "throw new Error('broken')", "", "console.log('loading')"]) {
      const dir = folder();
      expect(await answerOf(inline(dir, code), "read_file", dir)).toEqual({ decision: "deny", reason: DENIED });
    }
  });

  it("sets the variable for the check alone, and escapes only outside quotes", () => {
    const command = { program: "C:\\a%b\\m.exe", args: ["host.mjs"], env: { ELECTRON_RUN_AS_NODE: "1" } };
    const windows = hookScript(command, true);
    expect(windows).toContain("setlocal DisableDelayedExpansion\r\n");
    expect(windows).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(windows).toContain('set "M4CODE_CHECK_0=C:\\a%%b\\m.exe"\r\nset "M4CODE_CHECK_1=host.mjs"\r\n("%%M4CODE_CHECK_0%%" "%%M4CODE_CHECK_1%%") | ');
    expect(windows).toContain("Settings > Custom subagents");
    expect(hookScript({ ...command, env: {} }, true)).not.toContain("ELECTRON_RUN_AS_NODE");
    const unix = hookScript({ program: "/o'brien/m", args: [], env: command.env }, false);
    expect(unix).toContain("ELECTRON_RUN_AS_NODE='1' '/o'\\''brien/m'");
    // Anything but an answer is a refusal.
    expect(unix).toContain(`*) echo '{"decision":"deny",`);
    expect(unix).toContain("|| answer=\n");
  });

  it("is named by its full quoted path in hooks.json, and not rewritten when unchanged", () => {
    const data = folder("with space");
    const gemini = prepareReadOnly(data, { program: "p", args: [], env: {} });
    expect(gemini).toBe(join(data, "antigravity-read-only"));
    const hooks = JSON.parse(readFileSync(join(gemini, "config", "hooks.json"), "utf8")) as unknown;
    expect(hooks).toEqual({
      "m4code-read-only": {
        PreToolUse: [{ matcher: "*", hooks: [{ command: `"${join(gemini, "config", SCRIPT)}"`, timeout: 10 }] }],
      },
    });
    expect(prepareReadOnly(data, { program: "p", args: [], env: {} })).toBe(gemini);
    prepareReadOnly(data, { program: "q", args: [], env: {} });
    expect(readFileSync(join(gemini, "config", SCRIPT), "utf8")).toContain("q");
  });

  it("denies every tool during text generation", { timeout: 60_000 }, async () => {
    const data = folder();
    const plan = await run(antigravity.textGeneration(data));
    const gemini = join(data, "antigravity-text-generation");
    expect(plan.args).toEqual(["--gemini-dir", gemini]);
    expect(plan.env).toEqual([["AGY_CLI_DISABLE_AUTO_UPDATE", "true"]]);
    expect(prepareTextGeneration(data)).toBe(gemini);
    const done = await runScript(join(gemini, "config", SCRIPT), payload("read_file"));
    expect([done.code, JSON.parse(done.out).decision]).toEqual([0, "deny"]);
    expect(existsSync(join(gemini, "config", "skills"))).toBe(false);
  });

  it("is set up for a read-only child, running this host", async () => {
    const input = (childEdits: boolean | null) => ({
      cwd: ".",
      name: null,
      childEdits,
      settings: defaultSettings(),
      executableOverride: null,
      chrome: false,
      off: [],
    });
    expect((await run(antigravity.prepare(input(true)))).args).toEqual([]);
    const plan = await run(antigravity.prepare(input(false)));
    expect(plan.args).toEqual(["--gemini-dir", join(process.env["M4CODE_DATA_DIR"]!, "antigravity-read-only")]);
    const script = readFileSync(join(plan.args[1]!, "config", SCRIPT), "utf8");
    expect(script).toContain("--read-only-hook");
    expect(script).toContain(process.execPath);
  });
});

describe("what agy says", () => {
  it("goes instructions into the system prompt only when it offers that", () => {
    const offered = {
      agentInfo: { version: "1.5.29" },
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    };
    const instructions = "Links: link everything.";
    expect(antigravity.protocol.sessionMeta(offered, instructions)).toEqual({
      antigravity: { systemPrompt: { append: instructions }, eagerMcpServers: ["m4code"] },
    });
    expect(antigravity.protocol.sessionMeta({ agentInfo: { version: "1.4.0" }, agentCapabilities: {} }, instructions)).toBeNull();
    expect(antigravity.protocol.sessionMeta({ agentInfo: { version: "1.5.25" } }, instructions)).toBeNull();
    expect(antigravity.protocol.sessionMeta({ agentInfo: { version: "1.5.26-beta" } }, instructions)).not.toBeNull();
  });

  it("takes a steer as a prompt from 1.5", () => {
    const steer = (version?: string) => antigravity.protocol.liveSteering(version === undefined ? {} : { agentInfo: { version } });
    for (const version of ["1.5.0", "1.5.29", "v2.0.0"]) expect(steer(version)).toBe("prompt");
    for (const version of ["1.4.9", "1.5", "x", undefined]) expect(steer(version)).toBe("interruptRestart");
  });

  it("names the conversation a subagent launch started", () => {
    const output = `Created the following subagent:
{
  "conversationId":  "eb732883-43cb-4c36-84a6-dc79dcaba14f",
  "logAbsoluteUri":  "file:///tmp/transcript.jsonl"
}
The subagent will send you a message when it has completed its task.`;
    expect(spawnedSubagentId(output)).toBe("eb732883-43cb-4c36-84a6-dc79dcaba14f");
    expect(antigravity.protocol.startedConversation?.(output)).toBe("eb732883-43cb-4c36-84a6-dc79dcaba14f");
    expect(spawnedSubagentId('Created the following subagent: {"limits":{"a":"}"},"conversationId":" c "} {x}')).toBe("c");
    expect(spawnedSubagentId("Final answer from subagent")).toBeNull();
    expect(spawnedSubagentId("Created the following subagent: {broken")).toBeNull();
  });
});

const READING =
  '{"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.75,"reset_time":"2026-11-26T06:49:30Z"},{"window":"5h","remaining_fraction":0.5,"reset_time":"2026-11-19T11:49:30Z"}]}]}}}';

describe("agy's limits", () => {
  it("are read per group, rejecting bad readings", () => {
    const pools = parseUsage(READING, 100)!;
    expect(pools[0]?.name).toBe("Gemini Models");
    expect(pools[0]?.usage.five_hour?.utilization).toBe(0.5);
    expect(pools[0]?.usage.seven_day?.utilization).toBe(0.25);
    expect(parseUsage(READING.replace("0.75", "7"), 0)?.[0]?.usage.seven_day?.utilization).toBeNull();
    expect(parseUsage('{"status":"SUCCESS","response":"prose"}', 0)).toBeNull();
    expect(parseUsage(READING.replace("Gemini Models", " "), 0)).toBeNull();
  });

  it("are asked for only of an agy that answers without a model", () => {
    expect(versionHasUsage("1.1.11\n") && versionHasUsage("v1.2.0") && versionHasUsage("2.0.0")).toBe(true);
    for (const old of ["1.1.10", "0.9.99", "1.1", "dev"]) expect(versionHasUsage(old)).toBe(false);
    expect(loginHasStatus("  --status      Check status\n")).toBe(true);
    expect(loginHasStatus("Check --status")).toBe(false);
  });

  /** An agy of `version` that writes down how it was called. */
  function fakeAgy(version: string, { status = true, signedIn = true } = {}) {
    const dir = folder("agy");
    const calls = join(dir, "calls");
    const program = fakeProgram(
      dir,
      "agy",
      `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2).join(" ");
appendFileSync(${JSON.stringify(calls)}, args + " " + process.env.AGY_CLI_DISABLE_AUTO_UPDATE + "\\n");
if (args === "--version") console.log(${JSON.stringify(version)});
if (args === "help login") console.error(${JSON.stringify(status ? "  --status  Check" : "  --open  Open")});
if (args === "login --status") process.exit(${signedIn ? 0 : 1});
if (args.startsWith("-p")) console.log(${JSON.stringify(READING)});
`,
    );
    return { agy: { program }, dir, calls: () => readFileSync(calls, "utf8").trim().split("\n") };
  }

  it("come from the CLI once it is signed in, asking its version once", { timeout: 60_000 }, async () => {
    const fake = fakeAgy("1.5.0");
    expect((await run(readLimits(fake.agy, fake.dir)))[0]?.name).toBe("Gemini Models");
    await run(readLimits(fake.agy, fake.dir));
    expect(fake.calls()).toEqual([
      "--version true",
      "help login true",
      "login --status true",
      "-p /usage --output-format json true",
      "login --status true",
      "-p /usage --output-format json true",
    ]);
  });

  it("never start a sign-in", { timeout: 60_000 }, async () => {
    const out = fakeAgy("1.5.0", { signedIn: false });
    await expect(run(readLimits(out.agy, out.dir))).rejects.toThrow("Antigravity isn't signed in");
    expect(out.calls().some((call) => call.startsWith("-p"))).toBe(false);
    const old = fakeAgy("1.1.10");
    await expect(run(readLimits(old.agy, old.dir))).rejects.toThrow(
      "agy 1.1.10 is older than 1.1.11, which first answers /usage without the model",
    );
    expect(old.calls()).toEqual(["--version true"]);
    const blind = fakeAgy("1.5.0", { status: false });
    await expect(run(readLimits(blind.agy, blind.dir))).rejects.toThrow("agy 1.5.0 can't report its sign-in without starting one");
    expect(blind.calls()).toHaveLength(2);
    await expect(run(readLimits({ program: join(blind.dir, "gone") }, blind.dir))).rejects.toThrow("agy could not start");
  });
});

it("reads a sign-in status in its own words, and says nothing it cannot read", () => {
  const status = antigravity.signIn.status;
  if (status === null || !("read" in status)) throw new Error("antigravity's sign-in status runs a command");
  const read = status.read;
  expect(read(true, "Not signed in", "")).toEqual({ authenticated: false, account: null });
  expect(read(true, "Signed in as dev@example.com (Google OAuth).\n", "")).toEqual({ authenticated: true, account: "dev@example.com" });
  expect(read(false, "Not signed in", "")).toEqual({ authenticated: false, account: null });
});
