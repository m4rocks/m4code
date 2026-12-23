import type { CacheUsage } from "@/protocol/CacheUsage";
import type { TurnUsage } from "@/protocol/TurnUsage";

import { count, isObject } from "../../base/json.ts";

const CACHE_READS = ["cachedReadTokens", "cacheReadTokens", "cached_read_tokens", "cache_read_input_tokens"];
const CACHE_WRITES = ["cachedWriteTokens", "cacheWriteTokens", "cached_write_tokens", "cache_creation_input_tokens"];

function firstCount(value: unknown, keys: readonly string[]): number | null {
  if (!isObject(value)) return null;
  for (const key of keys) {
    const found = Object.hasOwn(value, key) ? count(value[key]) : null;
    if (found !== null) return found;
  }
  return null;
}

/** Omitted cache counters do not establish a cache miss. */
export function cacheReads(usage: unknown): number | null {
  return firstCount(usage, CACHE_READS);
}

/** Token and cache counts from an ACP `PromptResponse.usage` object (or Anthropic's snake_case fields). */
export function parseTurnUsage(usage: unknown): TurnUsage | null {
  if (!isObject(usage)) return null;
  const cachedRead = cacheReads(usage) ?? 0;
  const cachedWrite = firstCount(usage, CACHE_WRITES) ?? 0;
  const output = firstCount(usage, ["outputTokens", "output_tokens"]) ?? 0;
  const total = firstCount(usage, ["inputTokens"]);
  // Anthropic's snake_case `input_tokens` excludes cache reads and writes.
  const input =
    total !== null ? Math.max(total, cachedRead + cachedWrite) : (firstCount(usage, ["input_tokens"]) ?? 0) + cachedRead + cachedWrite;
  if (input === 0 && output === 0 && cachedRead === 0 && cachedWrite === 0) return null;
  return { input_tokens: input, cached_read_tokens: cachedRead, cached_write_tokens: cachedWrite, output_tokens: output };
}

export const NO_CACHE_USAGE: CacheUsage = {
  turns: 0,
  input_tokens: 0,
  cached_read_tokens: 0,
  cached_write_tokens: 0,
  output_tokens: 0,
  last_input_tokens: 0,
  last_cached_read_tokens: 0,
  last_cached_write_tokens: 0,
};

export function addTurn(usage: CacheUsage, turn: TurnUsage): CacheUsage {
  return {
    turns: usage.turns + 1,
    input_tokens: usage.input_tokens + turn.input_tokens,
    cached_read_tokens: usage.cached_read_tokens + turn.cached_read_tokens,
    cached_write_tokens: usage.cached_write_tokens + turn.cached_write_tokens,
    output_tokens: usage.output_tokens + turn.output_tokens,
    last_input_tokens: turn.input_tokens,
    last_cached_read_tokens: turn.cached_read_tokens,
    last_cached_write_tokens: turn.cached_write_tokens,
  };
}
