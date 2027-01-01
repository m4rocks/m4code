/**
 * Google Antigravity, which speaks ACP itself (`agy acp`). It resumes a session without replaying it, so an old
 * Antigravity conversation opens empty and carries on from where it was.
 */
import { join } from "node:path";

import { Effect } from "effect";

import { failure, messageOf } from "../../base/errors.ts";
import { at, isObject, text } from "../../base/json.ts";
import { dataDir } from "../../datadir.ts";
import { ownCommand } from "../../platform/process.ts";
import { loginKeychain } from "../../platform/write-block-mac.ts";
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
  statusLines,
} from "../adapter.ts";
import { sharedCapabilities, supported, type Terms } from "../capabilities.ts";
import { find, locate, noLaunchArgs, noProbeEnv, stdioMcp, subagentServer } from "../subagents.ts";
import { readLimits } from "./limits.ts";
import { HOOK_ARGS, prepareReadOnly, prepareTextGeneration } from "./read-only.ts";

/** How the read-only hook starts its check: this host, run again as a script. */
function hookCommand() {
  const own = ownCommand();
  return { ...own, args: [...own.args, ...HOOK_ARGS] };
}

const prepare = (input: SessionInput) =>
  input.childEdits !== false
    ? Effect.succeed(EMPTY_PLAN)
    : Effect.try({
        // Read-only runs from a Gemini folder whose hook refuses every tool but reading.
        try: () => ({ ...EMPTY_PLAN, args: ["--gemini-dir", prepareReadOnly(dataDir(), hookCommand())] }),
        catch: (error) => failure(`m4code couldn't set up Antigravity's read-only folder (${messageOf(error)})`, error),
      });

/** Text generation uses the unmodified harness with supported hooks denying every tool. */
const textGeneration = (folder: string) =>
  Effect.try({
    try: () => ({
      env: [["AGY_CLI_DISABLE_AUTO_UPDATE", "true"] as const],
      args: ["--gemini-dir", prepareTextGeneration(folder)],
      meta: null,
    }),
    catch: (error) => failure(`Could not prepare Antigravity text generation: ${messageOf(error)}`, error),
  });

type Version = readonly [number, number, number];

/** The release from which agy treats a concurrent `session/prompt` during a running turn as a mid-turn steer. */
const PROMPT_STEERING_RELEASE: Version = [1, 5, 0];
/** The release from which agy loads a client's MCP server up front when `_meta` names it eager. */
const EAGER_MCP_SERVERS_RELEASE: Version = [1, 5, 26];

/** `1.5.29` from `agentInfo.version`, ignoring anything after the third number (`1.5.29-beta`). */
function versionOf(initialized: unknown): Version | null {
  const version = text(at(initialized, "agentInfo", "version"));
  const parts = version?.trim().replace(/^v+/, "").split(/[.+-]/).slice(0, 3) ?? [];
  if (parts.length < 3 || !parts.every((part) => /^\d+$/.test(part))) return null;
  return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
}

function since(initialized: unknown, release: Version): boolean {
  const version = versionOf(initialized);
  if (version === null) return false;
  const differs = release.findIndex((part, index) => version[index] !== part);
  return differs < 0 || version[differs]! > release[differs]!;
}

/**
 * agy writes an MCP server's instructions to `instructions.md` and only points its prompt at the file, which the model
 * rarely opens, so m4code's instructions (links, generative UI, its tools) go into the system prompt itself. agy says
 * at `initialize` that it takes them (`agentCapabilities._meta.antigravity.systemPrompt.append`, 1.5 and later); an
 * agy that does not say so is sent none. From 1.5.26 it also loads m4code's MCP server eagerly, so the model sees
 * m4code's tools themselves rather than reaching them through `call_mcp_tool`.
 */
function sessionMeta(initialized: unknown, instructions: string): object | null {
  const takesPrompt = at(initialized, "agentCapabilities", "_meta", "antigravity", "systemPrompt", "append") === true;
  const antigravity = {
    ...(takesPrompt ? { systemPrompt: { append: instructions } } : {}),
    ...(since(initialized, EAGER_MCP_SERVERS_RELEASE) ? { eagerMcpServers: ["m4code"] } : {}),
  };
  return Object.keys(antigravity).length === 0 ? null : { antigravity };
}

const CREATED = "Created the following subagent:";

/** The conversation a subagent launch started, from the call's answer. */
export function spawnedSubagentId(answer: string): string | null {
  const after = answer.indexOf(CREATED);
  if (after < 0) return null;
  const rest = answer.slice(after + CREATED.length);
  const start = rest.indexOf("{");
  if (start < 0) return null;
  // The object may hold braces of its own, so each closing one is tried until it reads.
  for (let end = rest.indexOf("}", start); end >= 0; end = rest.indexOf("}", end + 1)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rest.slice(start, end + 1));
    } catch {
      continue;
    }
    return isObject(parsed) ? text(parsed["conversationId"])?.trim() || null : null;
  }
  return null;
}

const TERMS: Terms = {
  url: "https://antigravity.google/terms",
  sentence:
    "Running the unmodified Antigravity harness through its supported interfaces (ACP, subagent, headless CLI, MCP, skills, and hooks) is permitted.",
};

const PROVIDER: Provider = {
  program: "agy",
  args: ["acp"],
  windowsFallback: "agy/bin/agy.exe",
  missing: "agy was not found. Antigravity subagents need the Antigravity CLI installed.",
  // agy gives a command about ten seconds, then moves it to the background and ends the turn.
  resumesAfterBackground: true,
};

function readAuthStatus(ok: boolean, stdout: string, stderr: string): AuthReading {
  for (const line of statusLines(stdout, stderr)) {
    if (line.startsWith("Not signed in")) return SIGNED_OUT;
    if (!ok || !line.startsWith("Signed in as ")) continue;
    // "Signed in as dev@example.com (Google OAuth)."
    const account = line.slice("Signed in as ".length).split(" (")[0]!.trim().replace(/\.+$/, "");
    return signedInAs(account === "" ? null : account);
  }
  return AUTH_UNKNOWN;
}

export const antigravity: Adapter = {
  harness: "antigravity",
  installer: "antigravity",
  name: "Antigravity",
  serverName: "agy",
  server: subagentServer(PROVIDER),
  reopen: "resume",
  probeEachModel: true,
  deleteModelSession: false,
  prepare,
  files: (home) => {
    const gemini = join(home, ".gemini");
    return {
      // Its sign-in is in the keychain on macOS; on Windows Credential Manager stays closed inside the block.
      state: process.platform === "win32" ? [gemini] : [gemini, ...loginKeychain(home)],
      settings: [
        ...["config.json", "hooks.json", "mcp_config.json", "plugins", "rules", "skills"].map((name) => join(gemini, "config", name)),
        join(gemini, "antigravity-cli", "settings.json"),
        join(gemini, "GEMINI.md"),
      ],
    };
  },
  ownSandbox: null,
  configureMcp: stdioMcp,
  launchArgs: noLaunchArgs,
  // agy has no mode that skips its prompts (it rejects `yolo`), so Full Access runs in `default` and the host approves
  // its tool prompts; a switch then takes effect at once, without relaunching agy.
  modes: {
    "read-only": { native: "plan" },
    auto: { native: "auto" },
    "full-access": { hostApproved: "default" },
    aliases: { "accept-edits": "auto" },
  },
  discover: () => locate(PROVIDER),
  customPath: false,
  probeEnv: noProbeEnv,
  configRoot: (home) => join(home, ".gemini", "config"),
  globalSkills: (home) => join(home, ".gemini", "config", "skills"),
  projectSkills: ".agents/skills",
  resetCommands: ["clear"],
  worktree: { canResume: () => Effect.succeed(true), followed: null },
  protocol: {
    ...DEFAULT_PROTOCOL,
    sessionMeta,
    liveSteering: (initialized) => (since(initialized, PROMPT_STEERING_RELEASE) ? "prompt" : "interruptRestart"),
    worksUnprompted: true,
    startedConversation: spawnedSubagentId,
  },
  signIn: {
    program: "agy",
    locate: () => find("agy"),
    args: ["login"],
    status: { args: ["login", "--status"], read: readAuthStatus },
    logoutArgs: ["logout"],
    sessionHint: "Run `agy login` and sign in, then retry the session.",
    runHint: "Antigravity isn't signed in. Run `agy login` and sign in, then try again.",
  },
  usage: {
    read: () =>
      Effect.flatMap(locate(PROVIDER), (program) =>
        program === null ? Effect.fail(failure("agy was not found")) : readLimits({ program }, dataDir()),
      ),
    everyMs: 120_000,
    afterTurn: true,
  },
  textGeneration,
  probeSessionMeta: null,
  copiesSkills: true,
  capabilities: {
    ...sharedCapabilities(TERMS),
    models: supported(TERMS, "antigravity::models_catalog"),
    effort: supported(TERMS, "runner::tests::catalog_reads_efforts_for_each_model"),
    mcp: supported(TERMS, "antigravity::configure_mcp"),
    usage: supported(TERMS, "antigravity::limits::reads_usage"),
    subagents: supported(TERMS, "capabilities::antigravity_allows_conversation_actions_and_cross_harness_work"),
    textGeneration: supported(TERMS, "antigravity::text_generation_launch"),
  },
  steering: "active",
  steeringInterruptsTools: false,
  steeringAcceptsAttachments: true,
  steeringReason: null,
  mcpOff: ["prefer_own_tools"],
  provider: PROVIDER,
};
