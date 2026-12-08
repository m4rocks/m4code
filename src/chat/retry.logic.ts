import type { ConfigOption } from "@/protocol/ConfigOption";

/**
 * Retrying a turn and raising the thinking level. The legacy app resent the prompt with a prefix and stripped
 * older prefixes first, so a second retry does not stack quotes; the same rules apply here.
 */

export interface ThinkingLevel {
  id: string;
  /** The ACP category `threads.setOption` addresses, usually `thought_level`. */
  category: string;
  value: string;
  label: string;
}

export type NextThinking =
  | { kind: "higher"; level: ThinkingLevel }
  | { kind: "at-max" }
  | { kind: "unsupported" };

/** The live `thought_level` option, by id or by ACP category. */
export function thoughtLevelOption(config: ConfigOption[]): ConfigOption | null {
  return (
    config.find((option) => option.id === "thought_level") ??
    config.find((option) => option.category === "thought_level") ??
    null
  );
}

/**
 * The next level up from the option's current value. `default` is not a level, so it is skipped; with no
 * current match we start from `medium`, as the legacy app did.
 */
export function nextThinkingLevel(config: ConfigOption[]): NextThinking {
  const option = thoughtLevelOption(config);
  if (!option) return { kind: "unsupported" };
  const levels = option.choices.filter(([value]) => value.toLowerCase() !== "default");
  if (levels.length === 0) return { kind: "unsupported" };
  const current = levels.findIndex(([value]) => value === option.current);
  const medium = levels.findIndex(([value]) => value.toLowerCase() === "medium");
  const index = current >= 0 ? current : medium >= 0 ? medium : Math.min(1, levels.length - 1);
  const next = levels[index + 1];
  if (!next) return { kind: "at-max" };
  return {
    kind: "higher",
    level: { id: option.id, category: option.category, value: next[0], label: next[1] },
  };
}

const RETRY_HIGHER_PREFIX = "Please retry this request with higher thinking:";
const RETRY_PREFIX = "Please retry this request:";

/** A message the composer quoted whole, with every line's `>` removed. */
function unquoteBlock(text: string): string {
  const lines = text.split("\n");
  if (!lines.every((line) => line === "" || line.startsWith(">"))) return text;
  return lines.map((line) => line.replace(/^>\s?/, "")).join("\n");
}

/** Strips the retry framing older retries left behind, including a quoted copy of it. */
export function stripRetryPrefix(text: string): string {
  let rest = text.trim();
  for (;;) {
    const body = unquoteBlock(rest).trim();
    const prefix = [RETRY_HIGHER_PREFIX, RETRY_PREFIX].find((candidate) =>
      body.startsWith(candidate),
    );
    if (!prefix) return rest;
    rest = body.slice(prefix.length).trim();
  }
}

/** The message a retry sends: the user's own words, framed so the agent treats it as a second attempt. */
export function buildRetryPrompt(text: string, higher: boolean): string {
  const body = stripRetryPrefix(text).trim();
  const prefix = higher ? RETRY_HIGHER_PREFIX : RETRY_PREFIX;
  return `${prefix}\n\n${body}`;
}
