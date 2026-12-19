import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { readSetting } from "@/settings/settings.logic";

export const path = "client.intelligence";

/** The work Auto tells apart. Each model on the roster is tagged with the roles it may take. */
export const ROLES = [
  { name: "Think", hint: "Planning, brainstorming, debugging, research" },
  { name: "Build", hint: "Writing and changing code" },
  { name: "Review", hint: "Reviews and second opinions" },
  { name: "Quick", hint: "Small edits and short questions" },
] as const;
export const roleNames = ROLES.map((r) => r.name) as string[];

export type Entry = { harness: string; model: string; effort: string; roles: string[] };
export type Config = {
  enabled: boolean;
  roster: Entry[];
  strategy: string;
  reserve: number;
  strict: boolean;
  delegation: boolean;
  concurrency: number;
  background: boolean;
  effortScaling: boolean;
  scout: boolean;
};

/** Auto and its recommended options start on. Protect reserve stays opt-in: without a usage reading it refuses work. */
export const DEFAULTS: Omit<Config, "roster"> = {
  enabled: true, strategy: "Auto", reserve: 15, strict: false, delegation: true, concurrency: 1, background: true,
  effortScaling: true, scout: true,
};

export function config(settings: JsonValue | null): Config {
  const saved = readSetting(settings, path);
  const c = (saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}) as Partial<Config>;
  const roster = (Array.isArray(c.roster) ? c.roster : []).filter((e): e is Entry =>
    !!e && typeof e.harness === "string" && typeof e.model === "string")
    .map((e) => ({ ...e, effort: typeof e.effort === "string" ? e.effort : "", roles: Array.isArray(e.roles) ? e.roles.filter((r) => roleNames.includes(r)) : [] }));
  return { ...DEFAULTS, ...c, roster };
}

/** `/think …`, `/build …`, `/review …` or `/quick …` asks for a role directly. */
export function roleCommand(text: string, c: Config) {
  const match = /^\/([\w-]+)\s+([\s\S]+)/.exec(text);
  if (!match || !c.enabled) return null;
  const name = roleNames.find((key) => key.toLowerCase() === match[1]?.toLowerCase());
  return name ? { name, prompt: match[2]!.trim() } : null;
}
