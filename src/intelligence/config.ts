import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { readSetting } from "@/settings/settings.logic";

export const path = "client.intelligence";

export type Config = {
  /** Suggest another agent when that would use the subscriptions better. */
  suggestions: boolean;
  /** The share of a usage window below which m4code suggests another agent. */
  reserve: number;
};

export const DEFAULTS: Config = { suggestions: true, reserve: 15 };

export function config(settings: JsonValue | null): Config {
  const saved = readSetting(settings, path);
  const c = (saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}) as Partial<Config>;
  return {
    suggestions: typeof c.suggestions === "boolean" ? c.suggestions : DEFAULTS.suggestions,
    reserve: typeof c.reserve === "number" ? Math.min(50, Math.max(0, c.reserve)) : DEFAULTS.reserve,
  };
}
