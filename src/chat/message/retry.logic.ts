import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Effort } from "@/protocol/Effort";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { ModelInfo } from "@/protocol/ModelInfo";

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

/**
 * The options the retry buttons read, filled in from the harness while the session has none of its own. A session
 * whose agent is not running (after a restart, before its next message) has no live config, which left a message
 * without its "Retry with higher thinking" button and with no models to retry with. The thinking levels and models
 * the composer's picker offers in that case stand in, at the thread's own effort and model; the host keeps a level or
 * model chosen this way and applies it when the session starts.
 */
export function withHarnessOptions(
  config: ConfigOption[],
  harness: { efforts: Effort[]; models: ModelInfo[] } | undefined,
  thread: { effort: string | null; model: string | null } | undefined,
  labelOf: (effort: Effort) => string,
): ConfigOption[] {
  if (harness === undefined) return config;
  const allowedModels = harness.models.length > 0 ? new Set(harness.models.map((model) => model.id)) : null;
  // A live session's `model` option lists every model the agent offers, including ones excluded in Settings.
  let filtered = false;
  const base = config.map((option) => {
    if (allowedModels === null || (option.category !== "model" && option.id !== "model")) return option;
    const kept = option.choices.filter(([id]) => allowedModels.has(id));
    if (kept.length === 0 || kept.length === option.choices.length) return option;
    filtered = true;
    return { ...option, choices: kept };
  });
  const extra: ConfigOption[] = [];
  if (thoughtLevelOption(base) === null && harness.efforts.length > 0) {
    extra.push({
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      current: thread?.effort ?? "",
      choices: harness.efforts.map((effort) => [effort, labelOf(effort)]),
    });
  }
  const hasModel = base.some((option) => option.category === "model" || option.id === "model");
  if (!hasModel && harness.models.length > 0) {
    extra.push({
      id: "model",
      name: "Model",
      category: "model",
      current: thread?.model ?? "",
      choices: harness.models.map((model) => [model.id, model.name]),
    });
  }
  if (extra.length === 0) return filtered ? base : config;
  return [...base, ...extra];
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

/** What a user message shows: a retry's note says it was one, so the prefix meant for the agent is left out. */
export function shownText(text: string, origin: EntryOrigin | null | undefined): string {
  return origin?.kind === "retry" ? stripRetryPrefix(text) : text;
}

/** The message a retry sends: the user's own words, framed so the agent treats it as a second attempt. */
export function buildRetryPrompt(text: string, higher: boolean): string {
  const body = stripRetryPrefix(text).trim();
  const prefix = higher ? RETRY_HIGHER_PREFIX : RETRY_PREFIX;
  return `${prefix}\n\n${body}`;
}
