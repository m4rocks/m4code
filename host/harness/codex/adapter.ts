/**
 * OpenAI Codex, through Zed's `codex-acp`, the same server Codex subagents use. It builds on Codex's own Rust core
 * rather than the `codex` binary, but reads the user's `~/.codex` config and `codex login`.
 */
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";

import { type Failure, failure, messageOf } from "../../base/errors.ts";
import { at, isObject, type JsonObject, text } from "../../base/json.ts";
import type { SessionTools } from "../../mcp/session.ts";
import { batchArgument } from "../../platform/command.ts";
import { findExecutable } from "../../platform/find.ts";
import type { NoteField } from "../acp/elicitation.ts";
import {
  type Adapter,
  AUTH_UNKNOWN,
  type AuthReading,
  DEFAULT_PROTOCOL,
  EMPTY_PLAN,
  type Provider,
  type SessionPlan,
  SIGNED_OUT,
  signedInAs,
  statusLines,
  withEnv,
} from "../adapter.ts";
import { sharedCapabilities, supported, type Terms } from "../capabilities.ts";
import { callNews, compactionUpdate } from "../compaction.ts";
import { inlineConfig } from "../inline-config.ts";
import { find, isAgentText, noProbeEnv, sessionSteering, subagentServer } from "../subagents.ts";
import { SOURCE_CONTROL_PREFERENCE } from "../thread/prompt.ts";
import { codexLimits, REFRESH_EVERY_MS } from "./limits.ts";

const CONFIG_ENV = "CODEX_CONFIG";

/** How long Codex lets one of m4code's tools run: longer than the longest wait for the user (300 s). */
const TOOL_TIMEOUT_SECS = 630;

/** The user's inline config with m4code's MCP server in it. */
export const mcpConfig = (inherited: string | undefined, tools: SessionTools): Effect.Effect<string, Failure> =>
  Effect.suspend(() => {
    const invalid = failure(`${CONFIG_ENV} must be a JSON object.`);
    let config: unknown;
    try {
      config = inherited ? JSON.parse(inherited) : {};
    } catch {
      return Effect.fail(invalid);
    }
    if (!isObject(config)) return Effect.fail(invalid);
    const servers = Object.hasOwn(config, "mcp_servers") ? config["mcp_servers"] : {};
    if (!isObject(servers)) return Effect.fail(failure(`${CONFIG_ENV} mcp_servers must be a JSON object.`));
    // Codex can build the first turn's tool list before optional MCP servers finish starting.
    const m4code = {
      command: tools.command,
      args: tools.args,
      env: Object.fromEntries(tools.env),
      required: true,
      // Codex cuts a tool call off after 60 seconds by default; `ask_user`, `run_with_secret` and `delegate_wait` wait for longer.
      tool_timeout_sec: TOOL_TIMEOUT_SECS,
    };
    return Effect.succeed(JSON.stringify({ ...config, mcp_servers: { ...servers, m4code } }));
  });

const configureMcp = (tools: SessionTools, plan: SessionPlan) =>
  Effect.map(mcpConfig(process.env[CONFIG_ENV], tools), (config) => withEnv(plan, CONFIG_ENV, config));

const ignoreUpdate = (update: unknown): boolean =>
  isAgentText(update, (words) => {
    const said = words.trim();
    return (
      said.startsWith("Warning: This session was recorded with model ") &&
      said.includes(" but is resuming with ") &&
      said.includes("Consider switching back to ")
    );
  });

const objectAt = (value: unknown, key: string): JsonObject => {
  const inner = at(value, key);
  return isObject(inner) ? inner : {};
};

/**
 * What codex-acp says its own way (`tool-calls/reporters` in codex-acp 2.6):
 * - An MCP tool call comes as `kind: "execute"` titled `mcp.<server>.<tool>`, with its result only in `rawOutput` and
 *   `_meta.is_mcp_tool_call`. It is an MCP call here, named `<server>: <tool>`, whose result shows.
 * - A subagent starts with a `spawnAgent` collaboration call (`rawInput.receiverThreadIds`); it counts as one.
 * - A compaction comes as a `Compact conversation` call; it is the compaction notice, ended by its call's update.
 */
export function rewriteUpdate(update: unknown): unknown {
  const kind = at(update, "sessionUpdate");
  if (!isObject(update) || (kind !== "tool_call" && kind !== "tool_call_update")) return update;
  const title = text(update["title"]);
  if (title === "Compact conversation") return compactionUpdate(callNews(update));
  const input = update["rawInput"];
  const server = text(at(input, "server"));
  const mcp =
    at(update, "_meta", "is_mcp_tool_call") === true ||
    (title?.startsWith("mcp.") === true && server !== null && text(at(input, "tool")) !== null);
  if (mcp && server !== null) {
    const tool = text(at(input, "tool"));
    const meta = objectAt(update, "_meta");
    return {
      ...update,
      ...(Object.hasOwn(update, "kind") ? { kind: "other" } : {}),
      ...(title?.startsWith("mcp.") === true && tool !== null ? { title: `${server}: ${tool}` } : {}),
      _meta: { ...meta, m4code: { ...objectAt(meta, "m4code"), mcpServer: server } },
    };
  }
  const spawns =
    (title === "spawnAgent" && Array.isArray(at(input, "receiverThreadIds"))) ||
    at(update, "_meta", "codex", "collaboration", "tool") === "spawnAgent";
  const started = at(update, "_meta", "codex", "subagent", "activity") === "started" || at(input, "activityKind") === "started";
  const unnamed = (at(input, "subagent_type") ?? null) === null;
  if ((!spawns && !started) || !unnamed || !(isObject(input) || (input ?? null) === null)) return update;
  return { ...update, rawInput: { ...(isObject(input) ? input : {}), subagent_type: "codex" } };
}

/**
 * codex-acp gives a question that takes an answer of the user's own a second field for it, marked
 * `_meta.codex.role = "user_note"` with the question's id, and the question the option "None of the above"
 * (`buildUserInputSchema` in codex-acp 2.6).
 */
const elicitationNote: NoteField = (_field, schema) => {
  const question = text(at(schema, "_meta", "codex", "questionId"));
  return at(schema, "_meta", "codex", "role") === "user_note" && question !== null ? [question, "None of the above"] : null;
};

/** A text-generation run: no web search, shell, apps, hooks or subagents, and read-only. */
const textGeneration = () =>
  Effect.gen(function* () {
    const config = yield* inlineConfig(CONFIG_ENV);
    const features = config["features"] ?? {};
    if (!isObject(features)) return yield* failure("Codex features configuration must be an object.");
    const off = { shell_tool: false, apps: false, hooks: false, multi_agent: false };
    return {
      env: [
        [CONFIG_ENV, JSON.stringify({ ...config, web_search: "disabled", features: { ...features, ...off } })],
        ["INITIAL_AGENT_MODE", "read-only"],
      ] as const,
      args: [],
      meta: null,
    };
  });

/** The permission profile a session inside m4code's block runs with. */
const PROFILE = "m4code";

/** Where `npx` keeps what it fetched: `%LOCALAPPDATA%` leads elsewhere inside Windows' block, so it has to be named. */
const npmCache = (): string | null => {
  if (process.platform !== "win32") return null;
  const local = process.env["LOCALAPPDATA"];
  return process.env["npm_config_cache"] || (local ? join(local, "npm-cache") : null);
};

/** The script that starts Codex with `config` on top: a batch file on Windows, which codex-acp starts through `cmd.exe`. */
function profileScript(scratch: string, codex: string, config: readonly string[]): string {
  if (process.platform === "win32") {
    const script = join(scratch, "codex.cmd");
    const words = config.flatMap((entry) => ["-c", batchArgument(entry)]).join(" ");
    // Without the variable, `cmd.exe` looks for a bare `codex` in the project before the PATH.
    writeFileSync(script, `@echo off\r\nset "NoDefaultCurrentDirectoryInExePath=1"\r\n${batchArgument(codex)} ${words} %*\r\n`);
    return script;
  }
  const script = join(scratch, "codex");
  const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
  writeFileSync(script, `#!/bin/sh\nexec ${quoted(codex)} ${config.map((entry) => `-c ${quoted(entry)}`).join(" ")} "$@"\n`);
  chmodSync(script, 0o700);
  return script;
}

/**
 * Codex runs each command in a sandbox of its own, which can't be started inside m4code's. With a profile that allows
 * everything it starts none, while Auto keeps its reviewer for what Codex finds risky. codex-acp only lists the profiles
 * of the Codex it starts, and takes no arguments for it, so it is pointed at a script that adds them.
 */
const sandboxOff = (scratch: string) =>
  Effect.gen(function* () {
    // `npx` puts the Codex that came with codex-acp on the PATH; an installed codex-acp leaves it to the user's own.
    const named = process.env["CODEX_PATH"];
    if (!named && (yield* findExecutable("codex-acp")) !== null && (yield* findExecutable("codex")) === null) {
      return yield* failure("“Only write in this project” needs the Codex CLI on your PATH.");
    }
    // TOML's literal strings take no escaping in a batch file. Codex refuses to start when no profile is the default.
    const config = [
      `default_permissions='${PROFILE}'`,
      `permissions.${PROFILE}.filesystem={':root'='write'}`,
      `permissions.${PROFILE}.network={enabled=true}`,
      "approval_policy='on-request'",
      "approvals_reviewer='auto_review'",
    ];
    const script = yield* Effect.try({
      try: () => profileScript(scratch, named || "codex", config),
      catch: (error) => failure(`m4code couldn't ready Codex for this project: ${messageOf(error)}`, error),
    });
    const cache = npmCache();
    return [["CODEX_PATH", script] as const, ...(cache === null ? [] : [["npm_config_cache", cache] as const])];
  });

const TERMS: Terms = {
  url: "https://github.com/openai/codex/blob/main/LICENSE",
  sentence: "OpenAI Codex CLI is licensed under Apache-2.0 and runs with the user's own account under OpenAI's Terms of Use.",
};

const PROVIDER: Provider = {
  program: "npx",
  // Pinned so an upstream adapter change reaches users only with a m4code release.
  args: ["-y", "@agentclientprotocol/codex-acp@2.6.0"],
  windowsFallback: null,
  missing: "npx was not found on PATH. Codex subagents need Node.js.",
  resumesAfterBackground: false,
};

function readAuthStatus(ok: boolean, stdout: string, stderr: string): AuthReading {
  for (const line of statusLines(stdout, stderr)) {
    if (line.startsWith("Not logged in")) return SIGNED_OUT;
    const account = ok ? /^Logged in (?:using|as) (.*)$/.exec(line)?.[1] : undefined;
    if (account !== undefined) return signedInAs(account.trim());
  }
  return AUTH_UNKNOWN;
}

export const codex: Adapter = {
  harness: "codex",
  installer: { npm: "@openai/codex" },
  name: "Codex",
  serverName: "codex-acp",
  server: Effect.flatMap(findExecutable("codex-acp"), (program) =>
    program === null ? subagentServer(PROVIDER) : Effect.succeed({ program, args: [] }),
  ),
  reopen: "load",
  probeEachModel: true,
  deleteModelSession: false,
  prepare: (input) => {
    const plan: SessionPlan = input.childEdits === false ? { ...EMPTY_PLAN, env: [["INITIAL_AGENT_MODE", "read-only"] as const] } : EMPTY_PLAN;
    // Codex injects its commit-trailer rule as a developer message, which can outrank the preference appended to user
    // prompts (and slash commands never get that append at all), so the preference goes into the session's own system
    // prompt when Credit agents is off. codex-acp appends it to the user's developer instructions (pinned 2.6.0).
    return Effect.succeed(
      input.settings.disable_agent_attribution
        ? { ...plan, params: { systemPrompt: { mode: "append", content: [{ type: "text", text: SOURCE_CONTROL_PREFERENCE.trimStart() }] } } }
        : plan,
    );
  },
  files: (home) => {
    const root = process.env["CODEX_HOME"] || join(home, ".codex");
    const cache = npmCache();
    return { state: cache === null ? [root] : [root, cache], settings: ["config.toml", "hooks.json", "AGENTS.md", "AGENTS.override.md", "prompts", "rules", "skills"].map((name) => join(root, name)) };
  },
  ownSandbox: {
    modes: {
      "read-only": { native: "read-only" },
      auto: { native: `permission-profile:${PROFILE}` },
      "full-access": { native: "agent-full-access" },
      aliases: {},
    },
    environment: sandboxOff,
  },
  configureMcp,
  launchArgs: (model) => (model === null ? [] : ["-c", `model=${JSON.stringify(model)}`]),
  modes: {
    "read-only": { native: "read-only" },
    auto: { native: "agent" },
    "full-access": { native: "agent-full-access" },
    aliases: { "workspace-write": "auto" },
  },
  discover: () =>
    Effect.gen(function* () {
      const acp = yield* findExecutable("codex-acp");
      if (acp !== null) return acp;
      const cli = yield* findExecutable("codex");
      return cli !== null && (yield* findExecutable("npx")) !== null ? cli : null;
    }),
  customPath: false,
  probeEnv: noProbeEnv,
  configRoot: (home) => join(home, ".codex"),
  globalSkills: (home) => join(home, ".agents", "skills"),
  projectSkills: ".agents/skills",
  resetCommands: ["new", "clear"],
  worktree: { canResume: () => Effect.succeed(true), followed: null },
  protocol: {
    ...DEFAULT_PROTOCOL,
    ignoreUpdate,
    rewriteUpdate,
    elicitationNote,
    liveSteering: sessionSteering,
    // codex-acp generates its own title after a session's first turn on a hard-coded model, with no off switch; an
    // explicit rename ahead of it suppresses that call (pinned 2.6.0 skips the automatic write once renamed).
    renameMethod: "_session/rename",
    renameFromPrompt: true,
  },
  signIn: {
    program: "codex",
    locate: () => find("codex"),
    args: ["login"],
    status: { args: ["login", "status"], read: readAuthStatus },
    logoutArgs: ["logout"],
    sessionHint: "Sign in with `codex login`, then retry the session.",
    runHint: "Codex isn't signed in. Run `codex login`, then try again.",
  },
  usage: {
    read: () => Effect.map(codexLimits(), (usage) => [{ name: "Codex", usage }]),
    everyMs: REFRESH_EVERY_MS,
    afterTurn: true,
  },
  textGeneration,
  probeSessionMeta: null,
  copiesSkills: false,
  capabilities: {
    ...sharedCapabilities(TERMS),
    models: supported(TERMS, "codex::models_catalog"),
    mcp: supported(TERMS, "codex::configure_mcp"),
    usage: supported(TERMS, "codex::limits::reads_rollout_usage"),
    textGeneration: supported(TERMS, "text_generation::codex_launch"),
  },
  steering: "active",
  steeringInterruptsTools: false,
  steeringAcceptsAttachments: false,
  steeringReason: null,
  mcpOff: [],
  provider: PROVIDER,
};
