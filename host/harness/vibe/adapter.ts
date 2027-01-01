/** Mistral Vibe speaks ACP directly through vibe-acp. */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { Effect } from "effect";

import { failure, messageOf } from "../../base/errors.ts";
import { at, isObject, text } from "../../base/json.ts";
import { dataDir } from "../../datadir.ts";
import type { SessionTools } from "../../mcp/session.ts";
import { loginKeychain } from "../../platform/write-block-mac.ts";
import { type Adapter, DEFAULT_PROTOCOL, EMPTY_PLAN, type Provider, type SessionPlan } from "../adapter.ts";
import { sharedCapabilities, supported, type Terms } from "../capabilities.ts";
import { callNews, compactionUpdate } from "../compaction.ts";
import { find, locate, noLaunchArgs, stdioMcp, subagentServer } from "../subagents.ts";
import { vibeSignIn } from "./auth.ts";
import { LAUNCH_ENV, sessionEnv, TEXT_ENV } from "./env.ts";
import { guidanceEnv, guidedAgent } from "./guidance.ts";
import { vibeLimits } from "./usage.ts";

const PROGRAM = "vibe-acp";
const READ_ONLY = "Vibe's Ask policy can allow writes. Vibe has no read-only ACP mode.";

function configRoot(home: string = homedir()): string {
  const root = process.env["VIBE_HOME"];
  if (!root) return join(home, ".vibe");
  const relative = /^~(?:[\\/](.*))?$/.exec(root);
  return relative === null ? resolve(root) : join(home, relative[1] ?? "");
}

const configureMcp = (tools: SessionTools, plan: SessionPlan, { instructions, cwd }: { instructions: string; cwd: string }) =>
  Effect.gen(function* () {
    // Vibe keeps a server's tool list on disk under its name, command and arguments, so a changed list has to start with
    // other arguments to be read. The server ignores this one.
    const withMcp = yield* stdioMcp({ ...tools, args: [...tools.args, `tools-${tools.revision}`] }, plan);
    const guidance = yield* Effect.try({
      try: () => guidanceEnv(instructions, dataDir(), configRoot(), cwd),
      catch: (error) => failure(`m4code couldn't write its instructions for Vibe (${messageOf(error)})`, error),
    });
    return { ...withMcp, env: [...withMcp.env, ...guidance] };
  });

export function rewriteUpdate(update: unknown): unknown {
  const kind = at(update, "sessionUpdate");
  if (!isObject(update) || (kind !== "tool_call" && kind !== "tool_call_update")) return update;
  if (update["title"] === "Compacting conversation history..." || at(update, "_meta", "checkpoint_kind") === "compaction") {
    return compactionUpdate(callNews(update));
  }
  // Vibe repeats the effect metadata on progress updates even when rawInput is omitted.
  const meta = update["_meta"];
  if (!isObject(meta) || meta["effect_kind"] !== "subagent") return update;
  const agent = text(meta["agent"]) || text(at(update, "rawInput", "agent"));
  if (!agent) return update;
  const own = meta["m4code"];
  return { ...update, _meta: { ...meta, m4code: { ...(isObject(own) ? own : {}), subagent: agent } } };
}

const TERMS: Terms = {
  url: "https://github.com/mistralai/mistral-vibe/blob/main/LICENSE",
  sentence:
    "Subject to the terms and conditions of this License, each Contributor hereby grants to You a perpetual, worldwide, non-exclusive, no-charge, royalty-free, irrevocable copyright license to reproduce, prepare Derivative Works of, publicly display, publicly perform, sublicense, and distribute the Work and such Derivative Works in Source or Object form.",
};

const PROVIDER: Provider = {
  program: PROGRAM,
  args: [],
  windowsFallback: null,
  missing: "vibe-acp was not found on PATH. Install Mistral Vibe to use it.",
  resumesAfterBackground: false,
};

export const vibe: Adapter = {
  harness: "vibe",
  installer: { uv: "mistral-vibe" },
  name: "Mistral Vibe",
  serverName: PROGRAM,
  server: subagentServer(PROVIDER),
  reopen: "load",
  probeEachModel: false,
  deleteModelSession: true,
  prepare: (input) =>
    input.childEdits === false
      ? Effect.fail(failure(READ_ONLY))
      : Effect.succeed({ ...EMPTY_PLAN, env: sessionEnv(input.settings.disable_agent_attribution) }),
  files: (home) => {
    const root = configRoot(home);
    // Its sign-in may be in the keychain on macOS; on Windows Credential Manager stays closed inside the block.
    return { state: process.platform === "win32" ? [root] : [root, ...loginKeychain(home)], settings: ["config.toml", "agents", "hooks.toml", "prompts", "skills", "tools"].map((name) => join(root, name)) };
  },
  ownSandbox: null,
  configureMcp,
  launchArgs: noLaunchArgs,
  // Vibe 3.2 separates approval policies from agent profiles. Explore is a subagent only.
  modes: { "read-only": { unavailable: READ_ONLY }, auto: { native: "ask" }, "full-access": { native: "auto-approve" }, aliases: {} },
  discover: () => locate(PROVIDER),
  customPath: false,
  probeEnv: () => Effect.succeed(LAUNCH_ENV),
  configRoot,
  globalSkills: (home) => join(configRoot(home), "skills"),
  projectSkills: ".vibe/skills",
  resetCommands: [],
  worktree: { canResume: () => Effect.succeed(true), followed: null },
  protocol: {
    ...DEFAULT_PROTOCOL,
    rewriteUpdate,
    startOption: guidedAgent,
    compactRefusals: ["No conversation history to compact yet."],
    // A manual command also emits an unfinished checkpoint with a different id. Only the outer call receives the
    // result and the summary.
    ignoreUpdate: (update) =>
      at(update, "_meta", "checkpoint_kind") === "compaction" && at(update, "rawInput", "trigger") === "manual",
    liveSteering: () => "interruptRestart",
  },
  signIn: {
    program: "vibe",
    locate: () => find("vibe"),
    args: ["--setup"],
    // Vibe has no status command that answers without asking the user; vibe-acp answers `_auth/status` over ACP.
    status: { ask: () => vibeSignIn(PROVIDER) },
    logoutArgs: ["logout"],
    sessionHint: "Sign in with `vibe --setup`, then retry the session.",
    runHint: "Run `vibe --setup` to sign in or register an API key.",
  },
  usage: {
    read: () => vibeLimits(PROVIDER),
    everyMs: null,
    afterTurn: true,
    // Only a Mistral Vibe subscription plan has a budget; API-key accounts have none.
    optional: true,
  },
  textGeneration: () => Effect.succeed({ env: TEXT_ENV, args: [], meta: null }),
  probeSessionMeta: null,
  copiesSkills: false,
  capabilities: {
    ...sharedCapabilities(TERMS),
    models: supported(TERMS, "vibe::session_options_and_updates"),
    modes: supported(TERMS, "vibe::approval_policies"),
    effort: supported(TERMS, "vibe::session_options_and_updates"),
    mcp: supported(TERMS, "vibe::stdio_tools"),
    compaction: supported(TERMS, "vibe::compact_start_keeps_the_call_id"),
    usage: supported(TERMS, "vibe::reads_account_budget"),
    windowing: supported(TERMS, "vibe::session_options_and_updates"),
    rewind: supported(TERMS, "db::a_turn_keeps_its_place_until_a_rewind_cuts_it_off"),
    subagents: supported(TERMS, "vibe::a_read_only_child_is_refused"),
    textGeneration: supported(TERMS, "vibe::text_generation_launch"),
    plans: supported(TERMS, "vibe::session_options_and_updates"),
  },
  steering: "active",
  steeringInterruptsTools: true,
  steeringAcceptsAttachments: true,
  steeringReason: null,
  // Vibe flattens ACP text blocks into the user's message and can reject appended guidance as injected text.
  mcpOff: ["first_prompt_guidance"],
  // Vibe's `tool_timeout_sec` default, which an MCP server passed over ACP cannot change.
  toolTimeoutMs: 60_000,
  provider: PROVIDER,
};
