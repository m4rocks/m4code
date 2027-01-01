/**
 * Claude Code through `@anthropic-ai/claude-agent-sdk`, driven by m4code's bundled Node helper (`sdk/`). The adapter
 * runs the user's `claude` CLI, preserving their sign-in, settings and plugins.
 */
import { join } from "node:path";

import { Effect } from "effect";

import { failure } from "../../base/errors.ts";
import { at, isObject, type JsonObject, text } from "../../base/json.ts";
import { loginKeychain } from "../../platform/write-block-mac.ts";
import type { NoteField } from "../acp/elicitation.ts";
import {
  type Adapter,
  AUTH_UNKNOWN,
  type AuthReading,
  DEFAULT_PROTOCOL,
  EMPTY_PLAN,
  type SessionInput,
  type SessionPlan,
  SIGNED_OUT,
  signedInAs,
  withEnv,
} from "../adapter.ts";
import { sharedCapabilities, supported, type Terms } from "../capabilities.ts";
import { claudeHome } from "./costly.ts";
import { find, isAgentText, noLaunchArgs, stdioMcp } from "../subagents.ts";
import { discover, prepareSession, probeEnv, server } from "./launch.ts";
import { canResumeElsewhere, followedWorktree } from "./transcript.ts";
import { liveLimits } from "./usage.ts";

const TERMS: Terms = {
  url: "https://code.claude.com/docs/en/legal-and-compliance",
  sentence: "End users authenticate with their own direct credentials through the unmodified official Claude Code CLI.",
};

const NOT_FOUND = "Could not find the Claude Code CLI. Install it or set its path in Settings.";

/** Git Bash can't start inside Windows' write block, so Claude gets its PowerShell tool there and no Bash tool. */
function inBlock(plan: SessionPlan): SessionPlan {
  if (process.platform !== "win32") return plan;
  const options = at(plan.meta, "claudeCode", "options");
  const settings = at(options, "settings");
  const permissions = at(settings, "permissions");
  const deny = at(permissions, "deny");
  const held = { ...objectAt(permissions), deny: [...(Array.isArray(deny) ? deny : []), "Bash"] };
  const meta = { ...plan.meta, claudeCode: { options: { ...objectAt(options), settings: { ...objectAt(settings), permissions: held } } } };
  return { ...withEnv(plan, "CLAUDE_CODE_USE_POWERSHELL_TOOL", "1"), meta };
}

const objectAt = (value: unknown): JsonObject => (isObject(value) ? value : {});

const prepare = (input: SessionInput) =>
  Effect.suspend(() => {
    const claude = input.executableOverride;
    if (claude === null) return Effect.fail(failure(NOT_FOUND));
    const { env, meta } = prepareSession({ claude, name: input.name, chrome: input.chrome, off: input.off, settings: input.settings });
    const readOnly = input.childEdits === false;
    if (readOnly) meta.claudeCode.options["allowDangerouslySkipPermissions"] = false;
    const plan: SessionPlan = { ...EMPTY_PLAN, env, meta, permission: readOnly ? "read-only" : null };
    return Effect.succeed(plan);
  });

/**
 * Claude Code's notices about features m4code turns off for its sessions, which arrive as agent text: a Remote Control
 * set to start with every session reports, each time, that m4code's own setting refused it.
 */
const OWN_NOTICES = ["> **Could not start Remote Control:**"];

/** `AskUserQuestion` gives each question with options a companion field for the user's own answer. */
const elicitationNote: NoteField = (_field, schema) => {
  const question = text(at(schema, "_meta", "claude", "questionId"));
  return at(schema, "_meta", "claude", "role") === "user_note" && question !== null ? [question, null] : null;
};

function readAuthStatus(stdout: string): AuthReading {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return AUTH_UNKNOWN;
  }
  const loggedIn = at(parsed, "loggedIn");
  if (typeof loggedIn !== "boolean") return AUTH_UNKNOWN;
  if (!loggedIn) return SIGNED_OUT;
  const name = ["email", "subscriptionType", "authMethod"].map((key) => at(parsed, key)).find((value) => typeof value === "string");
  const account = typeof name === "string" ? name.trim() : "";
  return signedInAs(account === "" || account.toLowerCase() === "none" ? null : account);
}

export const claude: Adapter = {
  harness: "claude",
  installer: "claude",
  name: "Claude Code",
  serverName: "claude-agent-sdk",
  server,
  reopen: "load",
  probeEachModel: true,
  deleteModelSession: false,
  prepare,
  files: (home) => {
    const config = join(process.env["CLAUDE_CONFIG_DIR"] || home, ".claude.json");
    const state = [claudeHome(), join(home, ".cache", "claude"), join(home, ".local", "state", "claude")];
    return {
      // Its config is beside its folder. macOS has its sign-in in the keychain, and replaces the config through files of
      // the same name; Windows has the sign-in in its folder, and writes the config in place when it can't replace it.
      state:
        process.platform === "win32"
          ? [...state, { prefix: config }]
          : [...state, { prefix: config }, join(home, "Library", "Caches", "claude-cli-nodejs"), ...loginKeychain(home)],
      settings: ["settings.json", "settings.local.json", "CLAUDE.md", "agents", "commands", "hooks", "plugins", "rules", "skills"].map((name) => join(claudeHome(), name)),
    };
  },
  ownSandbox: null,
  inBlock,
  configureMcp: stdioMcp,
  launchArgs: noLaunchArgs,
  modes: {
    "read-only": { native: "plan" },
    auto: { native: "auto" },
    "full-access": { native: "bypassPermissions" },
    aliases: { default: "auto", acceptEdits: "auto", dontAsk: "auto" },
  },
  discover,
  customPath: true,
  probeEnv: (executable) =>
    executable === null ? Effect.fail(failure("Could not find the Claude Code CLI.")) : Effect.sync(() => probeEnv(executable)),
  configRoot: (home) => join(home, ".claude"),
  globalSkills: (home) => join(home, ".claude", "skills"),
  projectSkills: ".claude/skills",
  resetCommands: ["clear", "reset", "new"],
  worktree: { canResume: canResumeElsewhere, followed: followedWorktree },
  protocol: {
    ...DEFAULT_PROTOCOL,
    ignoreUpdate: (update) => isAgentText(update, (words) => OWN_NOTICES.some((notice) => words.trimStart().startsWith(notice))),
    elicitationNote,
    liveSteering: () => "sessionSteering",
    // Claude Code starts turns on its own: a background task's report, a scheduled wakeup.
    worksUnprompted: true,
    // It reports usage after every request; only the one that carries the cost ends a step.
    closesStep: (update) => at(update, "sessionUpdate") === "usage_update" && (at(update, "cost") ?? null) !== null,
    renameMethod: "_claude/rename_session",
  },
  signIn: {
    program: "claude",
    locate: (configured) => (configured === null ? find("claude") : Effect.succeed(configured)),
    args: ["auth", "login"],
    status: { args: ["auth", "status"], read: (_ok, stdout) => readAuthStatus(stdout) },
    logoutArgs: ["auth", "logout"],
    sessionHint: "Sign in with `claude auth login`, then retry the session.",
    runHint: "Sign in to Claude Code (`claude auth login`) first.",
  },
  usage: {
    // Running sessions also stream `rate_limit_event` updates.
    read: () => Effect.map(liveLimits(), (usage) => [{ name: "Claude Code", usage }]),
    // One small request: cheap enough every minute and right after each turn.
    everyMs: 60_000,
    afterTurn: true,
  },
  textGeneration: () =>
    Effect.succeed({
      env: [],
      args: [],
      meta: { claudeCode: { options: { tools: [], settingSources: [], persistSession: false, strictMcpConfig: true } } },
    }),
  probeSessionMeta: { claudeCode: { options: { persistSession: false } } },
  copiesSkills: false,
  capabilities: {
    ...sharedCapabilities(TERMS),
    models: supported(TERMS, "claude::models_catalog"),
    mcp: supported(TERMS, "claude::configure_mcp"),
    usage: supported(TERMS, "claude::usage::reads_limits"),
    textGeneration: supported(TERMS, "text_generation::claude_launch"),
  },
  steering: "active",
  steeringInterruptsTools: false,
  steeringAcceptsAttachments: true,
  reportsSteersRead: true,
  steeringReason: null,
  mcpOff: [],
  provider: null,
};
