import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { readSetting } from "@/settings/settings.logic";

export const path = "client.intelligence";
export const defaults: Record<string, string> = {
  Brainstormer: "Premium", Architect: "Premium", Advisor: "Premium", Debugger: "Premium",
  Engineer: "Standard", Reviewer: "Standard", Designer: "Standard", Researcher: "Standard", "Quick tasks": "Fast",
};
export const tiers = ["Premium", "Standard", "Fast"];
export type Choice = { harness: string; model: string; effort: string };
export type Role = { choices: Choice[]; instructions?: string; base?: string };
export type Config = {
  enabled: boolean;
  roles: Record<string, Role>;
  strategy: string;
  reserve: number;
  strict: boolean;
  delegation: boolean;
  concurrency: number;
  background: boolean;
};
export function config(settings: JsonValue | null): Config {
  const saved = readSetting(settings, path);
  const c = (saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}) as Partial<Config>;
  const roles: Record<string, Role> = {};
  for (const [name, role] of Object.entries(c.roles ?? {})) {
    if (Array.isArray(role?.choices) && /^[\p{L}\p{N}][\p{L}\p{N} -]{0,47}$/u.test(name)) {
      roles[name] = { ...role, choices: role.choices.filter((v) => v && typeof v.model === "string" && typeof v.harness === "string") };
    }
  }
  return { enabled: false, strategy: "Auto", reserve: 15, strict: false, delegation: false, concurrency: 1, background: false, ...c, roles };
}
export function roleNames(c: Config) {
  return [...new Set([...Object.keys(defaults), ...Object.keys(c.roles).filter((key) => !tiers.includes(key))])];
}
export function roleCommand(text: string, c: Config) {
  const match = /^\/([\w-]+)\s+([\s\S]+)/.exec(text);
  if (!match || !c.enabled) return null;
  const name = roleNames(c).find((key) => key.toLowerCase().replaceAll(" ", "-") === match[1]?.toLowerCase());
  return name ? { name, prompt: match[2]!.trim() } : null;
}
