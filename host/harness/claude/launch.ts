/** How Claude Code is found and what each process of it starts with. */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { type Failure, failure, messageOf } from "../../base/errors.ts";
import { dataDir } from "../../datadir.ts";
import { installBundledScript } from "../../platform/bundled-script.ts";
import { findExecutable } from "../../platform/find.ts";
import type { Settings } from "../../store/settings.ts";
import type { Environment, Server } from "../adapter.ts";
import { find } from "../subagents.ts";
import { allowedTools } from "../../mcp/features.ts";
import { claudeHome, readFileEnv } from "./costly.ts";
import { sessionSettings } from "./trim.ts";

/** Where the SDK finds the user's Claude Code. Without it, it would look for a copy of its own. */
export const EXECUTABLE_ENV = "CLAUDE_CODE_EXECUTABLE";
/** Identifies the caller to Claude Code (`User-Agent` / `cc_entrypoint`). */
export const ENTRYPOINT_ENV = "CLAUDE_CODE_ENTRYPOINT";

/**
 * The entrypoint of the Claude Code processes m4code starts. Honors `env.CLAUDE_CODE_ENTRYPOINT` from Claude's
 * `settings.json` (Claude Code reads it only from the process env), and otherwise says `m4code`, so sessions do not
 * inherit a host value or fall back to `sdk-ts`.
 */
export function entrypoint(home: string = claudeHome()): string {
  const set = readFileEnv(join(home, "settings.json"))[ENTRYPOINT_ENV];
  return (typeof set === "string" ? set.trim() : "") || "m4code";
}

export const probeEnv = (claude: string): Environment => [
  [EXECUTABLE_ENV, claude],
  ["CLAUDE_CODE_AUTO_CONNECT_IDE", "false"],
  ["CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "1"],
  [ENTRYPOINT_ENV, entrypoint()],
];

export interface LaunchOptions {
  readonly claude: string;
  readonly name: string | null;
  readonly chrome: boolean;
  readonly off: readonly string[];
  readonly settings: Settings;
}

/** The process environment and the session setup's `_meta`, whose options the SDK helper passes to `query()`. */
export function prepareSession({ claude, name, chrome, off, settings }: LaunchOptions): {
  env: Environment;
  meta: { claudeCode: { options: Record<string, unknown> } };
} {
  // Claude's thinking, summarized: with adaptive thinking on, Claude Code leaves its reasoning out of the stream
  // unless asked, so a turn shows no thoughts at all.
  const env: Environment =
    process.env["CLAUDE_CODE_THINKING_DISPLAY"] === undefined
      ? [...probeEnv(claude), ["CLAUDE_CODE_THINKING_DISPLAY", "summarized"]]
      : probeEnv(claude);
  const extraArgs = { ...(name === null ? {} : { name }), ...(chrome ? { chrome: null } : {}) };
  const session = {
    ...sessionSettings(settings.limits),
    // m4code schedules idle compaction itself, opt-in and against its own cache estimate.
    idleCompaction: false,
    ...(settings.disable_agent_attribution ? { attribution: { commit: "", pr: "" } } : {}),
    // The SDK's settings key is autoCompactEnabled; a plain autoCompact is silently ignored, leaving compaction on.
    ...(settings.auto_compact ? {} : { autoCompactEnabled: false }),
  };
  const options = {
    allowedTools: [...allowedTools(off), "mcp__m4code__workspace_context"],
    settings: session,
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
  };
  return { env, meta: { claudeCode: { options } } };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The user's `claude`: the explicit setting, the PATH, then the well-known install folders. */
export const discover = (configured: string | null): Effect.Effect<string | null> => {
  if (configured !== null && isFile(configured)) return Effect.succeed(configured);
  return Effect.map(findExecutable("claude"), (found) => {
    if (found !== null) return found;
    const home = homedir();
    const appData = process.env["APPDATA"];
    const candidates = [
      join(home, ".local", "bin", "claude.exe"),
      join(home, ".local", "bin", "claude"),
      join(home, ".claude", "local", "claude.exe"),
      join(home, ".claude", "local", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      ...(appData ? [join(appData, "npm", "claude.cmd")] : []),
    ];
    return candidates.find(isFile) ?? null;
  });
};

/** The bundled Claude Agent SDK helper (`sdk/` -> `helper.mjs`), which ships beside this code. */
const HELPER = fileURLToPath(new URL("./helper.mjs", import.meta.url));

/** Node and the helper, written into the data folder so every Claude session runs it from there. */
export const server: Effect.Effect<Server, Failure> = Effect.gen(function* () {
  const node = yield* find("node");
  if (node === null) return yield* failure("Node.js was not found on PATH. Install Node.js 22+ to run Claude Code sessions.");
  const helper = yield* Effect.try({
    try: () => installBundledScript(dataDir(), "claude-sdk", readFileSync(HELPER, "utf8")),
    catch: (error) => failure(`Could not prepare the Claude Agent SDK helper: ${messageOf(error)}`, error),
  });
  return { program: node, args: [helper] };
});
