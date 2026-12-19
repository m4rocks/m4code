import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { readSetting } from "@/settings/settings.logic";

export const path = "client.intelligence";

export type Config = {
  /** Let m4code set each session's effort from its messages, failures and ratings. */
  autoEffort: boolean;
  /** Suggest another agent when that would use the subscriptions better. */
  suggestions: boolean;
  /** Run a fast read-only Context Scout before heavy Hard-effort starts when a distinct small model is allowed. */
  scout: boolean;
  /** The share of a usage window below which m4code suggests another agent. */
  reserve: number;
};

export const DEFAULTS: Config = { autoEffort: true, suggestions: true, scout: true, reserve: 15 };

export function config(settings: JsonValue | null): Config {
  const saved = readSetting(settings, path);
  const c = (saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}) as Partial<Config>;
  return {
    autoEffort: typeof c.autoEffort === "boolean" ? c.autoEffort : DEFAULTS.autoEffort,
    suggestions: typeof c.suggestions === "boolean" ? c.suggestions : DEFAULTS.suggestions,
    scout: typeof c.scout === "boolean" ? c.scout : DEFAULTS.scout,
    reserve: typeof c.reserve === "number" ? Math.min(50, Math.max(0, c.reserve)) : DEFAULTS.reserve,
  };
}
