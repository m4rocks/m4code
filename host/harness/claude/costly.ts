/**
 * Settings that make Claude Code cost more, found in m4code's own environment and in Claude Code's `settings.json`
 * `env` block. Each one changed a real request in a measured run on Claude Code 2.1.319: with prompt caching off
 * nothing was read from the cache, and with tool search off the first request grew from 18k to 26k tokens.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { at, isObject, type JsonObject } from "../../base/json.ts";

/** Claude Code's data directory (`CLAUDE_CONFIG_DIR` is the documented override). */
export const claudeHome = (): string => process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude");

/** One variable that raises cost, and where it was found. */
export interface Finding {
  readonly name: string;
  readonly source: string;
  readonly effect: string;
}

export const NO_CACHE = "Turns prompt caching off, so every request pays full price for the whole conversation.";
const NO_TOOL_SEARCH = "Sends every tool definition in each request (about 8,000 more tokens in a measured run).";

const CACHING = [
  "DISABLE_PROMPT_CACHING",
  "DISABLE_PROMPT_CACHING_FABLE",
  "DISABLE_PROMPT_CACHING_HAIKU",
  "DISABLE_PROMPT_CACHING_MYTHOS",
  "DISABLE_PROMPT_CACHING_OPUS",
  "DISABLE_PROMPT_CACHING_SONNET",
];

const truthy = (value: string) => ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
const falsy = (value: string) => ["0", "false", "no", "off"].includes(value.trim().toLowerCase());

/**
 * What raises cost in `processEnv` (m4code's environment, which the sessions it starts inherit) and `fileEnv` (the
 * `env` block of `settings.json`). A variable set in both places is reported for the process environment.
 */
export function findCostly(processEnv: (name: string) => string | undefined, fileEnv: JsonObject): Finding[] {
  const look = (name: string): { source: string; value: string } | null => {
    const own = processEnv(name);
    if (own !== undefined) return { source: "m4code's environment", value: own };
    const value = at(fileEnv, name);
    return typeof value === "string" ? { source: "Claude Code's settings.json", value } : null;
  };
  const found: Finding[] = [];
  for (const name of CACHING) {
    const set = look(name);
    if (set !== null && truthy(set.value)) found.push({ name, source: set.source, effect: NO_CACHE });
  }
  const search = look("ENABLE_TOOL_SEARCH");
  if (search !== null && falsy(search.value)) {
    found.push({ name: "ENABLE_TOOL_SEARCH", source: search.source, effect: NO_TOOL_SEARCH });
  }
  return found;
}

/** The `env` block of the `settings.json` at `path`; empty when the file is missing or is not a JSON object. */
export function readFileEnv(path: string): JsonObject {
  try {
    const env = at(JSON.parse(readFileSync(path, "utf8")) as unknown, "env");
    return isObject(env) ? env : {};
  } catch {
    return {};
  }
}

/** `findCostly` on the real environment and Claude Code's own `settings.json`. */
export const scanCostly = (): Finding[] =>
  findCostly((name) => process.env[name], readFileEnv(join(claudeHome(), "settings.json")));
