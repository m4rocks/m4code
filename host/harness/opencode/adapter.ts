/** OpenCode, which speaks ACP itself (`opencode acp`), on the providers the user set up in OpenCode. */
import { join } from "node:path";

import { Effect } from "effect";

import { type Failure, failure } from "../../base/errors.ts";
import { at, isObject, type JsonObject, text } from "../../base/json.ts";
import { ARCHITECTURE_TOOLS, LSP_TOOLS, WORKSPACE_TOOL } from "../../mcp/tool-names.ts";
import { findExecutable } from "../../platform/find.ts";
import {
  type Adapter,
  AUTH_UNKNOWN,
  type AuthReading,
  DEFAULT_PROTOCOL,
  EMPTY_PLAN,
  type Provider,
  type SessionInput,
  SIGNED_OUT,
  signedInAs,
  withEnv,
} from "../adapter.ts";
import { sharedCapabilities, supported, type Terms, unsupported } from "../capabilities.ts";
import { compactionNews, compactionUpdate } from "../compaction.ts";
import { inlineConfig, parseConfig } from "../inline-config.ts";
import { find, noLaunchArgs, noProbeEnv, sessionSteering, stdioMcp, subagentServer } from "../subagents.ts";
import { goLimits } from "./usage.ts";

function configRoot(home: string): string {
  const xdg = process.platform === "win32" ? undefined : process.env["XDG_CONFIG_HOME"];
  return xdg ? join(xdg, "opencode") : join(home, ".config", "opencode");
}

/** OpenCode's inline config, which wins over the user's files. */
const CONFIG_ENV = "OPENCODE_CONFIG_CONTENT";

/**
 * What a read-only child gets on top of the user's own config. It pins the `build` agent and denies under it too,
 * because an agent's own permissions in a project's or the user's opencode.json beat the top-level ones. Only reading
 * and searching files is allowed: OpenCode has no sandbox that would let a command run without changing anything.
 */
export function readOnlyConfig(): object {
  const tools = [...LSP_TOOLS, ...ARCHITECTURE_TOOLS, WORKSPACE_TOOL].map((tool) => `m4code_${tool}`);
  const permission = { "*": "deny", read: "allow", glob: "allow", grep: "allow", list: "allow", ...Object.fromEntries(tools.map((tool) => [tool, "allow"])) };
  // OpenCode 2.6 reads `agents` (plural) with `permissions` rule arrays: the singular `agent` key is ignored
  // (verified against 2.6.7 with `opencode debug agents`), and the rule-array format is what its docs specify.
  // Broad rules come first and the specific allows after, as in OpenCode's own examples.
  const permissions = [
    { action: "*", resource: "*", effect: "deny" },
    ...["read", "glob", "grep", "list", ...tools].map((action) => ({ action, resource: "*", effect: "allow" })),
  ];
  return { default_agent: "build", permission, agents: { build: { permissions } } };
}

/** The config a session runs with: the user's inline one, the session's on top, and m4code's own compaction. */
export const managedConfig = (inherited: string | undefined, session: string | undefined): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const label = "OpenCode inline config must be a JSON object";
    const fromUser = yield* parseConfig(inherited, label);
    const fromSession = yield* parseConfig(session, label);
    const config: JsonObject = { ...fromUser, ...fromSession };
    const compaction = config["compaction"] ?? {};
    if (!isObject(compaction)) return yield* failure("OpenCode compaction config must be an object.");
    // OpenCode's built-in `question` tool is not supported over ACP, so the model uses m4code's `ask_user`. One word
    // for every permission ("allow") has to be spelled out for the tool to be named beside it.
    const given = config["permission"] ?? {};
    const rules = typeof given === "string" ? { "*": given } : given;
    // Both sides may define agents; a shallow spread would let the session's drop the user's.
    const userAgents = fromUser["agents"];
    const sessionAgents = fromSession["agents"];
    if (userAgents !== undefined && !isObject(userAgents)) return yield* failure("OpenCode agents config must be an object.");
    if (sessionAgents !== undefined && !isObject(sessionAgents)) return yield* failure("OpenCode agents config must be an object.");
    const agents = { ...(isObject(userAgents) ? userAgents : {}), ...(isObject(sessionAgents) ? sessionAgents : {}) };
    const title = agents["title"];
    return JSON.stringify({
      ...config,
      compaction: { ...compaction, auto: false, background: false },
      permission: isObject(rules) ? { ...rules, question: "deny" } : rules,
      // OpenCode's hidden title agent generates session titles on its own model calls, duplicating the titles m4code
      // settles itself. Verified against 2.6.7 with `opencode debug agents`: `agents.title.disabled` removes it; the
      // singular `agent` key is ignored.
      agents: { ...agents, title: { ...(isObject(title) ? title : {}), disabled: true } },
    });
  });

/**
 * OpenCode sends what a subagent (a child session) does through its own `opencode/session/child_update`, once asked
 * to. Without it, it shows a child's steps only while the turn that started the child runs, and nothing of a child
 * that goes on after it.
 */
const CHILD_UPDATES = "opencode/child-session-updates";
const CHILD_UPDATE = "opencode/session/child_update";

const ROUTED = ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"];

const objectOr = (value: unknown): JsonObject => (isObject(value) ? value : {});

/**
 * A child's update routed to its projected child thread (`_meta.m4code.subagentCallId`), plus a parent background call
 * tracking the child's lifecycle so the parent shows as working until the child settles.
 */
export function childUpdate(method: string, params: unknown): unknown[] {
  // ACP's SDK sends an extension under its name with a leading underscore.
  if (method.replace(/^_/, "") !== CHILD_UPDATE) return [];
  const child = text(at(params, "childSessionId"));
  if (child === null) return [];
  const id = `${child}:run`;
  const given = text(at(params, "title"));
  const title = given?.trim() ? given : "Subagent";
  const type = at(params, "type");
  if (type === "update") {
    const update = at(params, "update");
    if (!isObject(update) || !ROUTED.includes(text(update["sessionUpdate"]) ?? "")) return [];
    const meta = objectOr(update["_meta"]);
    const routed = { ...objectOr(meta["m4code"]), subagentCallId: id, subagentTitle: title };
    return [{ ...update, _meta: { ...meta, m4code: routed } }];
  }
  if (type !== "status") return [];
  const status = at(params, "status");
  if (status === "created" || status === "running") {
    return [
      {
        sessionUpdate: "tool_call",
        toolCallId: id,
        title,
        kind: "think",
        status: "in_progress",
        rawInput: { subagent_type: "opencode" },
        _meta: { m4code: { background: true, subagent: "opencode" } },
      },
    ];
  }
  if (status !== "completed" && status !== "failed" && status !== "interrupted") return [];
  const words =
    status === "completed" ? "Finished." : status === "interrupted" ? "Stopped." : (text(at(params, "error", "message")) ?? "Failed.");
  return [
    {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      title,
      status: status === "completed" ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text: words } }],
      _meta: { m4code: { background: false, subagent: "opencode" } },
    },
  ];
}

function rewriteUpdate(update: unknown): unknown {
  if (at(update, "sessionUpdate") !== "session_info_update") return update;
  const status = at(update, "_meta", "opencode/compaction");
  const news = compactionNews({ ...objectOr(status), sessionUpdate: "compaction_update" });
  return news === null ? update : compactionUpdate(news);
}

const prepare = (input: SessionInput) =>
  Effect.map(
    managedConfig(process.env[CONFIG_ENV], input.childEdits === false ? JSON.stringify(readOnlyConfig()) : undefined),
    (config) => withEnv(EMPTY_PLAN, CONFIG_ENV, config),
  );

/** A text-generation run, with every permission denied. */
const textGeneration = () =>
  Effect.map(inlineConfig(CONFIG_ENV), (inherited) => {
    const denied = { "*": "deny" };
    const agents = isObject(inherited["agents"]) ? inherited["agents"] : {};
    const title = agents["title"];
    const config = {
      ...inherited,
      default_agent: "build",
      permission: denied,
      // Same key and rule format as readOnlyConfig.
      agents: {
        ...agents,
        build: { permissions: [{ action: "*", resource: "*", effect: "deny" }] },
        // One-shot runs are new sessions too, so they would start the hidden title agent's call as well.
        title: { ...(isObject(title) ? title : {}), disabled: true },
      },
    };
    return { env: [[CONFIG_ENV, JSON.stringify(config)] as const], args: [], meta: null };
  });

const TERMS: Terms = {
  url: "https://github.com/anomalyco/opencode/blob/dev/LICENSE",
  sentence:
    "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (MIT License).",
};

const PROVIDER: Provider = {
  program: "opencode",
  args: ["acp"],
  windowsFallback: null,
  missing: "opencode was not found on PATH. OpenCode subagents need OpenCode installed.",
  resumesAfterBackground: false,
};

/** `opencode auth list` prints a tree with one bulleted line per provider. */
function readCredentials(stdout: string): AuthReading {
  const lower = stdout.toLowerCase();
  if (lower.includes("0 credentials") || lower.includes("no credentials")) return SIGNED_OUT;
  const providers = stdout
    .split("\n")
    .map((line) => line.trim().replace(/^[│├└●◆◇•\- ]+/, ""))
    .filter((line) => line !== "" && !/^credentials|auth\.json|credentials?$/i.test(line));
  return providers.length === 0 ? SIGNED_OUT : signedInAs(providers[0]!);
}

export const opencode: Adapter = {
  harness: "opencode",
  installer: { npm: "opencode-ai" },
  name: "OpenCode",
  serverName: "opencode",
  server: subagentServer(PROVIDER),
  reopen: "load",
  probeEachModel: true,
  deleteModelSession: true,
  prepare,
  configureMcp: stdioMcp,
  launchArgs: noLaunchArgs,
  // OpenCode's `build` agent asks only where the user's OpenCode config says to, which is Auto. It has no agent that
  // skips those prompts, so Full Access runs `build` too and the host approves them, as for Antigravity.
  modes: { "read-only": { native: "plan" }, auto: { native: "build" }, "full-access": { hostApproved: "build" }, aliases: {} },
  discover: () => findExecutable("opencode"),
  customPath: false,
  probeEnv: noProbeEnv,
  configRoot,
  globalSkills: (home) => join(configRoot(home), "skills"),
  projectSkills: ".opencode/skills",
  resetCommands: ["new", "clear"],
  worktree: { canResume: () => Effect.succeed(true), followed: null },
  protocol: {
    ...DEFAULT_PROTOCOL,
    clientMeta: { [CHILD_UPDATES]: true },
    extension: childUpdate,
    rewriteUpdate,
    liveSteering: sessionSteering,
  },
  signIn: {
    program: "opencode",
    locate: () => find("opencode"),
    args: ["auth", "login"],
    status: { args: ["auth", "list"], read: (ok, stdout) => (ok ? readCredentials(stdout) : AUTH_UNKNOWN) },
    logoutArgs: [],
    sessionHint: "Sign in with `opencode auth login`, then retry the session.",
    runHint: "OpenCode isn't signed in. Run `opencode auth login`, then try again.",
  },
  usage: {
    read: () => goLimits(),
    everyMs: 120_000,
    afterTurn: true,
    // Only an OpenCode Go plan has limits.
    optional: true,
  },
  textGeneration,
  probeSessionMeta: null,
  copiesSkills: false,
  capabilities: {
    ...sharedCapabilities(TERMS),
    models: supported(TERMS, "opencode::models_catalog"),
    mcp: supported(TERMS, "opencode::configure_mcp"),
    compaction: supported(TERMS, "opencode::managed_compaction_config"),
    usage: supported(TERMS, "opencode::go_usage"),
    textGeneration: supported(TERMS, "opencode::text_generation_launch"),
    plans: unsupported("OpenCode does not emit structured plan updates over ACP.", TERMS),
  },
  steering: "active",
  steeringInterruptsTools: false,
  steeringAcceptsAttachments: false,
  steeringReason: null,
  mcpOff: [],
  provider: PROVIDER,
};
