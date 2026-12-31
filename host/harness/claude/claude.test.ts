import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { defaultSettings } from "../../store/settings.ts";
import { parseRfc3339 } from "../limits/rfc3339.ts";
import { fakeProgram, scratch, throwawayHome, WINDOWS } from "../test-kit.ts";
import { claude } from "./adapter.ts";
import { allowedTools } from "../../mcp/features.ts";
import { claudeHome, findCostly, NO_CACHE, readFileEnv, scanCostly } from "./costly.ts";
import { discover, entrypoint, ENTRYPOINT_ENV, prepareSession, probeEnv, server } from "./launch.ts";
import { findTranscript, worktreeSessionState } from "./transcript.ts";
import { parseSkillLimits, sessionSettings, skillLimitsText } from "./trim.ts";
import { liveLimits, parseLiveUsage } from "./usage.ts";

const folder = scratch("claude");
let home = "";
throwawayHome(() => (home = folder("home")));

const run = Effect.runPromise;
const session = (options: Partial<Parameters<typeof prepareSession>[0]> = {}) =>
  prepareSession({ claude: "claude", name: null, chrome: false, off: [], settings: defaultSettings(), ...options });
const input = (childEdits: boolean | null, executableOverride: string | null = "/usr/local/bin/claude") => ({
  cwd: "/tmp",
  name: null,
  childEdits,
  settings: defaultSettings(),
  executableOverride,
  chrome: false,
  off: [],
});

const entered = '{"type":"worktree-state","worktreeSession":{"worktreeName":"t1","worktreePath":"/wt/t1"},"sessionId":"s"}';
const exited = '{"type":"worktree-state","worktreeSession":null,"sessionId":"s"}';

function transcript(content: string, id = "s"): string {
  const project = join(claudeHome(), "projects", "p");
  mkdirSync(project, { recursive: true });
  const path = join(project, `${id}.jsonl`);
  writeFileSync(path, content);
  return path;
}

describe("a transcript", () => {
  it("says by its last worktree line where the session is", async () => {
    const path = transcript(`{"type":"user"}\n${entered}\n{"type":"assistant"}`);
    expect(await worktreeSessionState(path)).toEqual({ entered: true, path: "/wt/t1" });
    writeFileSync(path, `${entered}\n${exited}\n`);
    expect(await worktreeSessionState(path)).toEqual({ entered: false });
    writeFileSync(path, '{"type":"user"}\n{"worktree-state":1}\n"worktree-state" broken\n');
    expect(await worktreeSessionState(path)).toBeNull();
  });

  it("is read from the end, across chunks and lines longer than one", { timeout: 30_000 }, async () => {
    const filler = `{"type":"assistant","text":"${"é".repeat(100)}"}\n`;
    const long = `{"type":"user","text":"${"x".repeat(2_500_000)}"}\n`;
    // The state line starts in one chunk and ends in the next.
    const path = transcript(`${filler.repeat(3000)}${entered}\n${long}${filler.repeat(10_000)}`);
    expect(await worktreeSessionState(path)).toEqual({ entered: true, path: "/wt/t1" });
    writeFileSync(path, `${long.repeat(3)}`);
    expect(await worktreeSessionState(path)).toBeNull();
    const tail = (1 << 20) - Math.floor(entered.length / 2);
    writeFileSync(path, `${long}${entered}\n${"y".repeat(tail - 1)}\n`);
    expect(await worktreeSessionState(path)).toEqual({ entered: true, path: "/wt/t1" });
  });

  it("decides whether a session opens elsewhere, and where it went", async () => {
    expect(await findTranscript(claudeHome(), "s")).toBeNull();
    expect(await run(claude.worktree.canResume("s"))).toBe(true);
    const worktree = folder("wt");
    const main = folder("main");
    const line = entered.replace("/wt/t1", worktree.replaceAll("\\", "/"));
    transcript(`${line}\n`);
    expect(await run(claude.worktree.canResume("s"))).toBe(false);
    expect(await run(claude.worktree.followed!("s", main))).toBe(worktree.replaceAll("\\", "/"));
    transcript(`${line}\n${exited}\n`);
    expect(await run(claude.worktree.canResume("s"))).toBe(true);
    expect(await run(claude.worktree.followed!("s", main))).toBe(main);
    expect(await run(claude.worktree.followed!("s", join(main, "gone")))).toBeNull();
    transcript(`${entered}\n`);
    expect(await run(claude.worktree.followed!("s", main))).toBeNull();
    expect(await run(claude.worktree.followed!("other", main))).toBeNull();
  });
});

describe("a Claude Code launch", () => {
  it("says m4code is calling unless settings.json says otherwise", () => {
    expect(entrypoint(join(home, "none"))).toBe("m4code");
    const settings = join(claudeHome(), "settings.json");
    mkdirSync(claudeHome(), { recursive: true });
    for (const [body, expected] of [
      ["{}", "m4code"],
      ['{"env":{"CLAUDE_CODE_ENTRYPOINT":"   "}}', "m4code"],
      ['{"env":{"CLAUDE_CODE_ENTRYPOINT":" custom-entry "}}', "custom-entry"],
    ] as const) {
      writeFileSync(settings, body);
      expect(entrypoint()).toBe(expected);
    }
    expect(probeEnv("/usr/local/bin/claude")).toEqual([
      ["CLAUDE_CODE_EXECUTABLE", "/usr/local/bin/claude"],
      ["CLAUDE_CODE_AUTO_CONNECT_IDE", "false"],
      ["CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "1"],
      [ENTRYPOINT_ENV, "custom-entry"],
    ]);
  });

  it("asks for summarized thinking unless the user chose a display", () => {
    expect(session().env.at(-1)).toEqual(["CLAUDE_CODE_THINKING_DISPLAY", "summarized"]);
    process.env["CLAUDE_CODE_THINKING_DISPLAY"] = "omitted";
    expect(session().env.map(([name]) => name)).not.toContain("CLAUDE_CODE_THINKING_DISPLAY");
  });

  it("writes the session's options in the order the Rust host did", () => {
    const settings = { ...defaultSettings(), disable_agent_attribution: true, auto_compact: false, limits: { skills_off: ["dataviz"] } };
    const { options } = session({ settings, name: "Title", chrome: true, off: ["sessions"] }).meta.claudeCode;
    expect(JSON.stringify(options["settings"])).toBe(
      '{"enableArtifact":false,"disableArtifact":true,"disableBundledSkills":true,"env":{"CLAUDE_CODE_DISABLE_CLAUDE_API_SKILL":"1","CLAUDE_CODE_DISABLE_ADVISOR_TOOL":"1"},"disableWorkflows":true,"disableRemoteControl":true,"disableClaudeAiConnectors":true,"permissions":{"deny":["CronCreate","CronDelete","CronList","ScheduleWakeup","RemoteTrigger","SendMessage","PushNotification","DesignSync","ReportFindings"]},"skillOverrides":{"dataviz":"off"},"idleCompaction":false,"attribution":{"commit":"","pr":""},"autoCompactEnabled":false}',
    );
    expect(options["extraArgs"]).toEqual({ name: "Title", chrome: null });
    expect(Object.keys(options)).toEqual(["allowedTools", "settings", "extraArgs"]);
    const plain = session().meta.claudeCode.options;
    expect(Object.keys(plain)).toEqual(["allowedTools", "settings"]);
    expect(plain["settings"]).toMatchObject({ idleCompaction: false });
    expect(plain["settings"]).not.toHaveProperty("attribution");
    expect(plain["settings"]).not.toHaveProperty("autoCompactEnabled");
  });

  it("allows m4code's tools unasked, without those switched off", () => {
    const all = allowedTools([]);
    expect(all).toContain("mcp__m4code__delegate");
    expect(all).not.toContain("mcp__m4code__run_check");
    const off = allowedTools(["sessions", "lsp", "set_model"]);
    expect(off).not.toContain("mcp__m4code__delegate");
    expect(off).not.toContain("mcp__m4code__lsp_hover");
    expect(off).not.toContain("mcp__m4code__set_model");
    expect(off).toContain("mcp__m4code__list_models");
    expect(session({ off: ["sessions"] }).meta.claudeCode.options["allowedTools"]).toContain("mcp__m4code__workspace_context");
  });

  it("lets an editing subagent inherit the permission, and locks a read-only one", async () => {
    const editable = await run(claude.prepare(input(true)));
    expect([editable.permission, editable.options]).toEqual([null, []]);
    expect(editable.meta).not.toHaveProperty("claudeCode.options.allowDangerouslySkipPermissions");
    const readOnly = await run(claude.prepare(input(false)));
    expect(readOnly.permission).toBe("read-only");
    expect(readOnly.meta).toHaveProperty("claudeCode.options.allowDangerouslySkipPermissions", false);
    await expect(run(claude.prepare(input(null, null)))).rejects.toThrow(
      "Could not find the Claude Code CLI. Install it or set its path in Settings.",
    );
    await expect(run(claude.probeEnv(null))).rejects.toThrow("Could not find the Claude Code CLI.");
  });

  it("finds the CLI by the set path, the PATH, then where installers put it", async () => {
    const set = fakeProgram(folder(), "mine", "");
    expect(await run(discover(set))).toBe(set);
    process.env["PATH"] = folder("empty");
    const installed = join(home, ".local", "bin", "claude");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(installed, "");
    expect(await run(discover(join(home, "gone")))).toBe(installed);
  });

  it("runs the helper it ships from the data folder, through Node", async () => {
    const found = await run(server);
    expect(found.args).toHaveLength(1);
    expect(found.args[0]!.startsWith(join(process.env["M4CODE_DATA_DIR"]!, "claude-sdk-"))).toBe(true);
    expect(existsSync(found.args[0]!)).toBe(true);
    expect(readFileSync(found.args[0]!, "utf8")).toBe(readFileSync(new URL("./helper.mjs", import.meta.url), "utf8"));
  });

  it("never compacts idle sessions on its own", () => {
    expect(session().meta.claudeCode.options["settings"]).toHaveProperty("idleCompaction", false);
  });

  it("turns both attribution defaults off when agent credits are disabled", () => {
    const settings = { ...defaultSettings(), disable_agent_attribution: true };
    expect(session({ settings }).meta.claudeCode.options["settings"]).toHaveProperty("attribution", { commit: "", pr: "" });
    expect(session().meta.claudeCode.options["settings"]).not.toHaveProperty("attribution");
  });

  it("reads a sign-in status in its own words, and says nothing it cannot read", () => {
    const status = claude.signIn.status;
    if (status === null || !("read" in status)) throw new Error("claude's sign-in status runs a command");
    const read = status.read;
    expect(read(true, '{"loggedIn":true,"email":"dev@example.com","authMethod":"claudeai"}', "")).toEqual({
      authenticated: true,
      account: "dev@example.com",
    });
    expect(read(true, '{"loggedIn":false,"authMethod":"none"}', "")).toEqual({ authenticated: false, account: null });
    expect(read(true, "not json", "")).toEqual({ authenticated: null, account: null });
  });

  it("answers a question's note field with its question", () => {
    const schema = { _meta: { claude: { role: "user_note", questionId: "q_0" } } };
    expect(claude.protocol.elicitationNote("q_0_other", schema)).toEqual(["q_0", null]);
    expect(claude.protocol.elicitationNote("q_0", { _meta: { claude: { questionId: "q_0" } } })).toBeNull();
  });

  it("leaves out only its own notices", () => {
    const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    expect(claude.protocol.ignoreUpdate(chunk("\n> **Could not start Remote Control:** off"))).toBe(true);
    expect(claude.protocol.ignoreUpdate(chunk("It says > **Could not start Remote Control:**"))).toBe(false);
    expect(claude.protocol.ignoreUpdate({ ...chunk("> **Could not start Remote Control:**"), sessionUpdate: "agent_thought_chunk" })).toBe(false);
  });
});

describe("the live usage answer", () => {
  const body =
    '{"five_hour":{"utilization":37.0,"resets_at":"2026-12-09T18:00:00.000000+00:00"},"seven_day":{"utilization":181.5,"resets_at":null},"seven_day_opus":null}';

  it("is read as shares of each window", () => {
    expect(parseLiveUsage(body, 42)).toEqual({
      five_hour: { utilization: Math.fround(0.37), resets_at: parseRfc3339("2026-12-09T18:00:00Z"), seen_at: 42 },
      seven_day: { utilization: 1, resets_at: null, seen_at: 42 },
    });
    expect(parseLiveUsage('{"error":"nope"}', 42)).toBeNull();
    expect(parseLiveUsage("<html>", 42)).toBeNull();
  });

  const signIn = () => {
    mkdirSync(claudeHome(), { recursive: true });
    writeFileSync(join(claudeHome(), ".credentials.json"), '{"claudeAiOauth":{"accessToken":"tok"}}');
  };

  it("is asked for with Claude Code's own sign-in", async () => {
    signIn();
    const asked: [string, unknown][] = [];
    const usage = await run(
      liveLimits(((url: string, init: RequestInit) => {
        asked.push([url, init.headers]);
        return Promise.resolve(new Response(body));
      }) as typeof fetch),
    );
    expect(usage.five_hour?.utilization).toBe(Math.fround(0.37));
    expect(asked).toEqual([
      [
        "https://api.anthropic.com/api/oauth/usage",
        { Authorization: "Bearer tok", "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-code/2.1.0 (m4code)" },
      ],
    ]);
  });

  it("says why there is none", async () => {
    const failing = (answer: () => Promise<Response>) => run(liveLimits(answer as typeof fetch));
    if (process.platform !== "darwin") {
      await expect(failing(() => Promise.reject(new Error("unused")))).rejects.toThrow("no Claude Code sign-in to read the usage with");
    }
    signIn();
    await expect(failing(() => Promise.resolve(new Response("", { status: 401 })))).rejects.toThrow("Anthropic answered 401 Unauthorized");
    await expect(failing(() => Promise.reject(new Error("offline")))).rejects.toThrow("could not reach Anthropic: offline");
    await expect(failing(() => Promise.resolve(new Response("{}")))).rejects.toThrow("unreadable usage answer");
  });
});

describe("settings that cost more", () => {
  const none = () => undefined;
  const names = (found: readonly { name: string }[]) => found.map((f) => f.name);

  it("are not found in a clean setup", () => {
    expect(findCostly(none, {})).toEqual([]);
  });

  it("say where they were set", () => {
    const env = (name: string) => (name === "DISABLE_PROMPT_CACHING_HAIKU" ? "1" : undefined);
    expect(findCostly(env, {})).toEqual([{ name: "DISABLE_PROMPT_CACHING_HAIKU", source: "m4code's environment", effect: NO_CACHE }]);
    const found = findCostly(none, { DISABLE_PROMPT_CACHING: "true", ENABLE_TOOL_SEARCH: "false" });
    expect(names(found)).toEqual(["DISABLE_PROMPT_CACHING", "ENABLE_TOOL_SEARCH"]);
    expect(found.every((f) => f.source === "Claude Code's settings.json")).toBe(true);
  });

  it("do not count a variable set to off, and take the environment over the file", () => {
    expect(findCostly(none, { DISABLE_PROMPT_CACHING: "0", ENABLE_TOOL_SEARCH: "true" })).toEqual([]);
    const env = (name: string) => (name === "DISABLE_PROMPT_CACHING" ? "1" : undefined);
    expect(findCostly(env, { DISABLE_PROMPT_CACHING: "1" })[0]?.source).toBe("m4code's environment");
  });

  it("read an empty env block from a missing or broken file", () => {
    const tmp = folder();
    expect(readFileEnv(join(tmp, "missing.json"))).toEqual({});
    writeFileSync(join(tmp, "bad.json"), "{ nope");
    expect(readFileEnv(join(tmp, "bad.json"))).toEqual({});
    mkdirSync(claudeHome(), { recursive: true });
    writeFileSync(join(claudeHome(), "settings.json"), '{"env":{"DISABLE_PROMPT_CACHING_OPUS":"yes"}}');
    delete process.env["DISABLE_PROMPT_CACHING_OPUS"];
    expect(names(scanCostly())).toContain("DISABLE_PROMPT_CACHING_OPUS");
  });
});

describe("what a session goes without", () => {
  it("is the fluff, keeping what the model expects", async () => {
    const limits = await run(parseSkillLimits("dataviz, claude-api"));
    const settings = sessionSettings(limits) as { permissions: { deny: string[] }; env: object; skillOverrides: object };
    expect(settings.permissions.deny).toContain("ScheduleWakeup");
    expect(settings.permissions.deny).toContain("PushNotification");
    for (const kept of ["AskUserQuestion", "EnterPlanMode", "NotebookEdit", "Bash"]) expect(settings.permissions.deny).not.toContain(kept);
    expect(settings.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS");
    expect(settings.skillOverrides).toEqual({ dataviz: "off", "claude-api": "off" });
    expect(sessionSettings({ skills_off: [] })).not.toHaveProperty("skillOverrides");
  });

  it("turning trims and skills off takes out only what m4code added", () => {
    const withSkills = sessionSettings({ skills_off: ["dataviz", "m4:do"] });
    expect(withSkills).toMatchObject({
      env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1", CLAUDE_CODE_DISABLE_CLAUDE_API_SKILL: "1" },
      skillOverrides: { dataviz: "off", "m4:do": "off" },
    });
    // With every skill back on, m4code's session settings keep only its own trims and nothing from the user.
    const off = sessionSettings({ skills_off: [] });
    expect(off).not.toHaveProperty("skillOverrides");
    expect(off).toEqual({
      enableArtifact: false,
      disableArtifact: true,
      disableBundledSkills: true,
      env: { CLAUDE_CODE_DISABLE_CLAUDE_API_SKILL: "1", CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" },
      disableWorkflows: true,
      disableRemoteControl: true,
      disableClaudeAiConnectors: true,
      permissions: { deny: ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger", "SendMessage", "PushNotification", "DesignSync", "ReportFindings"] },
    });
    expect(sessionSettings({ skills_off: [] })).toEqual(off);
  });

  it("validates and deduplicates the skills field", async () => {
    expect(await run(parseSkillLimits(" "))).toEqual({ skills_off: [] });
    const limits = await run(parseSkillLimits("dataviz,\tm4:do  dataviz\r\nx_y.z"));
    expect(limits.skills_off).toEqual(["dataviz", "m4:do", "x_y.z"]);
    expect(skillLimitsText(limits)).toBe("dataviz, m4:do, x_y.z");
    await expect(run(parseSkillLimits("a/b"))).rejects.toThrow("Skills: “a/b” is not a skill name (letters, digits, - _ : .).");
  });
});

describe("an unset config folder", () => {
  it("is the one in the home folder, also when the variable is empty", () => {
    process.env["CLAUDE_CONFIG_DIR"] = "";
    expect(claudeHome()).toBe(join(home, ".claude"));
    expect(WINDOWS || claudeHome().startsWith("/")).toBe(true);
  });
});
