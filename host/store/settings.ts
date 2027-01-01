/**
 * The environment settings as they are stored and sent: the shape of a `Settings` value is the wire shape, so it is
 * written as it is. Keys keep the order below.
 */
import type { Command } from "@/protocol/Command";
import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { Permission } from "@/protocol/Permission";
import { isDeepStrictEqual } from "node:util";

import * as d from "./decode.ts";
import { HARNESSES, harness, permission } from "./wire.ts";

export interface TextGenerationModel {
  harness: Harness;
  id: string;
}

export type Editor = "VsCode" | "Zed";
export type UsageDisplay = "used" | "left";
/** What a message sent while the agent works does: wait for the turn to end, or reach the agent in it. */
export type FollowUp = "queue" | "steer";
/** A group of m4code's tools the user can switch off. */
export type Feature = (typeof FEATURES)[number];
export type Trim = (typeof TRIMS)[number];
/** A harness that runs as a custom subagent: every one but Claude Code. */
export type Agent = Exclude<Harness, "claude">;

/** A model an agent offers. `efforts` is `null` while not discovered, and empty when it has no effort control. */
export interface AgentModel {
  efforts: Effort[] | null;
  id: string;
  name: string;
}

export interface NewSessionDefaults {
  model: string | null;
  effort: Effort | null;
  permission_mode: Permission | null;
  /** Whether new sessions may write only in their project, where the host can hold them to it. */
  project_only: boolean;
}

export interface SubagentAccess {
  on: boolean;
  edits: boolean;
  /** Other harnesses may run this one as a subagent, and its sessions may start other harnesses. */
  cross_harness: boolean;
}

export type CustomSubagents = Record<Agent, boolean> &
  Record<`${Agent}_models`, string[]> &
  Record<`${Agent}_edits`, boolean> &
  Record<`${Agent}_catalog`, AgentModel[]> &
  Record<`${Agent}_cross_harness`, boolean>;

export interface AgentChoice extends SubagentAccess {
  /** The ids of the models switched on, each one agent type. */
  models: string[];
  /** The models the agent offered when the page last asked. */
  catalog: AgentModel[];
}

export interface InstalledSkill {
  name: string;
  source: string;
  skill_id: string;
  description: string;
  installed_at: number;
}

export interface SkillsConfig {
  installed: InstalledSkill[];
  global_enabled: string[];
  project_enabled: Record<string, string[]>;
}

export interface Settings {
  claude_path: string | null;
  shell: string | null;
  update_url: string | null;
  editor: Editor | null;
  scale: number | null;
  chrome_default: boolean;
  harness: Harness;
  limit_policy: LimitPolicy;
  enabled_harnesses: Harness[] | null;
  new_session: NewSessionDefaults;
  text_generation_model: TextGenerationModel | null;
  architecture_model: TextGenerationModel | null;
  m4code_tools_off: Feature[];
  trimmed_tools: Trim[];
  applied_trims: string[];
  limits: { skills_off: string[] };
  custom_subagents: CustomSubagents;
  claude_subagents: SubagentAccess;
  claude_models: AgentModel[];
  claude_picked: string[];
  harness_modes: Record<string, [id: string, name: string][]>;
  harness_commands: Record<string, Command[]>;
  skills: SkillsConfig;
  follow_up: FollowUp;
  auto_compact: boolean;
  idle_compact: boolean;
  auto_compact_k: number;
  usage_display: UsageDisplay;
  /** The model group whose usage limits to show, per harness; absent means every group. */
  usage_groups: Record<string, string>;
  notify_model_on_limit: boolean;
  /** Models (`harness:model`) that get closer nudging: failed-edit restarts and turn-end verification reminders. */
  close_nudge_models: string[];
  disable_agent_attribution: boolean;
  notify_finished: boolean;
  notify_needs_you: boolean;
  notify_failed: boolean;
  notify_limited: boolean;
  remove_merged_worktrees: boolean;
  auto_close_github: boolean;
  wake_lock: boolean;
  close_to_tray: boolean;
  tailscale_serve: boolean;
  auto_update: boolean;
  start_on_login: boolean;
  auto_resume_on_startup: boolean;
  /** The one session Hex captures are sent to, or null. Of this computer only, so never shared with linked desktops. */
  hex_session: string | null;
}

/** Context tokens in thousands at which automatic compaction runs unless the user set another. */
export const DEFAULT_COMPACT_K = 400;

export const FEATURES = ["github", "sessions", "model", "lsp", "check", "secrets"] as const;

const TRIMS = [
  "bundled_skills",
  "workflows",
  "remote_control",
  "claude_ai_connectors",
  "artifacts",
  "plan_mode",
  "ask_user_question",
  "scheduled_tasks",
  "schedule_wakeup",
  "remote_trigger",
  "send_message",
  "push_notification",
  "design_sync",
  "notebook_edit",
  "report_findings",
  "git_instructions",
  "claude_api_skill",
  "explore_plan_agents",
  "advisor_tool",
  "background_tasks",
] as const;

export const AGENTS = HARNESSES.filter((h): h is Agent => h !== "claude");

const effort = d.variant<Effort>(["low", "medium", "high", "xhigh", "max"]);
const strings = d.array(d.string);

const textGenerationModel: d.Decoder<TextGenerationModel> = (value) => {
  const fields = d.object(value, "struct TextGenerationModel");
  return { harness: d.required(fields, "harness", harness), id: d.required(fields, "id", d.string) };
};

const limitPolicy: d.Decoder<LimitPolicy> = (value) => {
  const fields = d.object(value, "internally tagged enum LimitPolicy");
  const kind = d.required(fields, "kind", d.variant(["pause", "autoResume", "handoff"] as const));
  if (kind !== "handoff") return { kind };
  return { kind, harness: d.required(fields, "harness", harness), model: d.maybe(fields, "model", d.string) };
};

/**
 * Before the four universal modes, a default chosen for another harness than Claude Code was saved only as that
 * harness's mode id. `accept-edits` was Antigravity's, and `fullAccess` the id shown before an adapter had answered.
 * The rest are the ids each harness names its modes by, and their older neighbours.
 */
const MODE_IDS: ReadonlyMap<string, Permission> = new Map([
  ["read_only", "read-only"],
  ["readOnly", "read-only"],
  ["default", "read-only"],
  ["workspace-write", "read-only"],
  ["ask", "read-only"],
  ["manual", "read-only"],
  ["dontAsk", "read-only"],
  ["accept-edits", "auto"],
  ["fullAccess", "full-access"],
  ["acceptEdits", "auto"],
  ["plan", "read-only"],
  ["auto", "auto"],
  ["bypassPermissions", "full-access"],
  ["read-only", "read-only"],
  ["agent", "auto"],
  ["agent-full-access", "full-access"],
  ["build", "auto"],
  ["auto-approve", "full-access"],
]);

const newSession: d.Decoder<NewSessionDefaults> = (value) => {
  const fields = d.object(value, "struct SavedDefaults");
  const model = d.maybe(fields, "model", d.string);
  const chosenEffort = d.maybe(fields, "effort", effort);
  const mode = d.maybe(fields, "permission_mode", permission);
  const id = d.maybe(fields, "mode_id", d.string);
  return { model, effort: chosenEffort, permission_mode: mode ?? (id === null ? null : (MODE_IDS.get(id) ?? null)), project_only: d.maybe(fields, "project_only", d.boolean) ?? false };
};

const agentModel: d.Decoder<AgentModel> = (value) => {
  const fields = d.object(value, "struct AgentModel");
  return {
    efforts: d.maybe(fields, "efforts", d.array(effort)),
    id: d.required(fields, "id", d.string),
    name: d.required(fields, "name", d.string),
  };
};

const command: d.Decoder<Command> = (value) => {
  const fields = d.object(value, "struct Command");
  return { name: d.required(fields, "name", d.string), description: d.required(fields, "description", d.string) };
};

const DEFAULT_ACCESS: SubagentAccess = { on: true, edits: true, cross_harness: true };

/** Claude's older settings stored the two delegation switches independently. */
const claudeSubagents: d.Decoder<SubagentAccess> = (value) => {
  const fields = d.object(value, "struct SubagentAccess");
  const on = d.optional(fields, "on", d.boolean, true);
  const edits = d.optional(fields, "edits", d.boolean, true);
  const both = d.optional(fields, "cross_harness", d.boolean, true) && on;
  return { on: both, edits, cross_harness: both };
};

/** Flat keys for each agent, as state files have them. */
const customSubagents: d.Decoder<CustomSubagents> = (value) => {
  const fields = d.object(value);
  const out: Record<string, unknown> = {};
  for (const agent of AGENTS) {
    // Merges the old independent switches without enabling previously refused delegation.
    const on = d.optional(fields, agent, d.boolean, true);
    const both = d.optional(fields, `${agent}_cross_harness`, d.boolean, true) && on;
    out[agent] = both;
    out[`${agent}_models`] = d.optional(fields, `${agent}_models`, strings, []);
    out[`${agent}_edits`] = d.optional(fields, `${agent}_edits`, d.boolean, true);
    out[`${agent}_catalog`] = d.optional(fields, `${agent}_catalog`, d.array(agentModel), []);
    out[`${agent}_cross_harness`] = both;
  }
  return out as CustomSubagents;
};

const installedSkill: d.Decoder<InstalledSkill> = (value) => {
  const fields = d.object(value, "struct InstalledSkill");
  return {
    name: d.required(fields, "name", d.string),
    source: d.required(fields, "source", d.string),
    skill_id: d.required(fields, "skill_id", d.string),
    description: d.optional(fields, "description", d.string, ""),
    installed_at: d.optional(fields, "installed_at", d.i64, 0),
  };
};

const skills: d.Decoder<SkillsConfig> = (value) => {
  const fields = d.object(value, "struct SkillsConfig");
  return {
    installed: d.optional(fields, "installed", d.array(installedSkill), []),
    global_enabled: d.optional(fields, "global_enabled", strings, []),
    project_enabled: d.optional(fields, "project_enabled", d.sortedMap(strings), {}),
  };
};

/** Features removed since a `settings.json` was saved (such as `"visual"`) are ignored. */
const features: d.Decoder<Feature[]> = (value) =>
  d.array((item) => item)(value).flatMap((item) => {
    const known = d.attempt(d.variant(FEATURES), item);
    return known === null ? [] : [known];
  });

const limits: d.Decoder<Settings["limits"]> = (value) => ({
  skills_off: d.optional(d.object(value, "struct Limits"), "skills_off", strings, []),
});

/** The older name of a setting. */
const OLD_NAME = "claudiu_tools_off";

type Field<T> = readonly [read: d.Decoder<T>, fallback: () => T];

const field = <T>(read: d.Decoder<T>, fallback: () => T): Field<T> => [read, fallback];
const optionField = <T>(read: d.Decoder<T>): Field<T | null> => [d.nullable(read), () => null];
const flag = (on: boolean): Field<boolean> => [d.boolean, () => on];
const list = <T>(read: d.Decoder<T>): Field<T[]> => [d.array(read), () => []];

const FIELDS: { readonly [K in keyof Settings]: Field<Settings[K]> } = {
  claude_path: optionField(d.string),
  shell: optionField(d.string),
  update_url: optionField(d.string),
  editor: optionField(d.variant<Editor>(["VsCode", "Zed"])),
  scale: optionField(d.u32),
  chrome_default: flag(false),
  harness: field(harness, () => "claude"),
  limit_policy: field(limitPolicy, () => ({ kind: "pause" })),
  enabled_harnesses: optionField(d.array(harness)),
  new_session: field(newSession, () => ({ model: null, effort: null, permission_mode: null, project_only: false })),
  text_generation_model: optionField(textGenerationModel),
  architecture_model: optionField(textGenerationModel),
  m4code_tools_off: field(features, () => []),
  trimmed_tools: list(d.variant(TRIMS)),
  applied_trims: list(d.string),
  limits: field(limits, () => ({ skills_off: [] })),
  custom_subagents: field(customSubagents, () => customSubagents({})),
  claude_subagents: field(claudeSubagents, () => ({ ...DEFAULT_ACCESS })),
  claude_models: list(agentModel),
  claude_picked: list(d.string),
  harness_modes: field(d.sortedMap(d.array(d.pair(d.string, d.string))), () => ({})),
  harness_commands: field(d.sortedMap(d.array(command)), () => ({})),
  skills: field(skills, () => ({ installed: [], global_enabled: [], project_enabled: {} })),
  follow_up: field(d.variant<FollowUp>(["queue", "steer"]), () => "steer"),
  auto_compact: flag(true),
  idle_compact: flag(true),
  auto_compact_k: field(d.u64, () => DEFAULT_COMPACT_K),
  usage_display: field(d.variant<UsageDisplay>(["used", "left"]), () => "used"),
  usage_groups: field(d.sortedMap(d.string), () => ({})),
  notify_model_on_limit: flag(true),
  close_nudge_models: list(d.string),
  disable_agent_attribution: flag(false),
  notify_finished: flag(true),
  notify_needs_you: flag(true),
  notify_failed: flag(true),
  notify_limited: flag(true),
  remove_merged_worktrees: flag(true),
  auto_close_github: flag(true),
  wake_lock: flag(true),
  close_to_tray: flag(true),
  tailscale_serve: flag(true),
  auto_update: flag(true),
  start_on_login: flag(false),
  auto_resume_on_startup: flag(false),
  hex_session: optionField(d.string),
};

/** Reads a whole settings object; unknown keys are ignored. Throws `Invalid` in serde's words. */
export function decodeSettings(value: unknown): Settings {
  const fields = d.object(value, "struct Settings");
  if (Object.hasOwn(fields, OLD_NAME) && Object.hasOwn(fields, "m4code_tools_off")) {
    throw new d.Invalid("duplicate field `m4code_tools_off`");
  }
  const out: Record<string, unknown> = {};
  for (const [name, [read, fallback]] of Object.entries(FIELDS) as [string, Field<unknown>][]) {
    const saved = name === "m4code_tools_off" && Object.hasOwn(fields, OLD_NAME) ? OLD_NAME : name;
    out[name] = Object.hasOwn(fields, saved) ? read(fields[saved]) : fallback();
  }
  return out as unknown as Settings;
}

export const defaultSettings = (): Settings => decodeSettings({});

/** Why `value` does not read as the setting `key`, or `null` when it does. */
export function settingError(key: string, value: unknown): string | null {
  try {
    decodeSettings(Object.fromEntries([[key, value]]));
    return null;
  } catch (error) {
    if (error instanceof d.Invalid) return error.message;
    throw error;
  }
}

/** Stored settings as this build reads them, with the keys it could not read kept aside as they were saved. */
export interface StoredSettings {
  readonly settings: Settings;
  /**
   * Keys whose saved value does not decode here (a type an older or newer build wrote). The rest of the settings still
   * load, and a save writes these back untouched, so one bad key never costs the user every other choice.
   */
  readonly unreadable: Readonly<Record<string, unknown>>;
}

export function readStoredSettings(stored: unknown): StoredSettings {
  if (!d.isObject(stored)) return { settings: defaultSettings(), unreadable: {} };
  const whole = d.attempt(decodeSettings, stored);
  if (whole !== null) return { settings: whole, unreadable: {} };
  // Each key joins the ones that decode so far. Two names of one setting decode apart but not together, and that must
  // not cost the rest. The old name goes last, so it never stands in for the one it became.
  const saved = Object.entries(stored).sort(([a], [b]) => Number(a === OLD_NAME) - Number(b === OLD_NAME));
  const readable: [string, unknown][] = [];
  const unreadable: [string, unknown][] = [];
  for (const item of saved) {
    readable.push(item);
    if (d.attempt(decodeSettings, Object.fromEntries(readable)) === null) unreadable.push(readable.pop()!);
  }
  return {
    settings: d.attempt(decodeSettings, Object.fromEntries(readable)) ?? defaultSettings(),
    unreadable: Object.fromEntries(unreadable),
  };
}

/** What to save: the settings in this build's shape, plus the unreadable keys exactly as they were. */
export const storedSettingsValue = (stored: StoredSettings): Record<string, unknown> => ({
  ...stored.settings,
  ...stored.unreadable,
});

/** The executable path set for `harness`. Only Claude Code takes one; it is saved as `claude_path`. */
export const executablePath = (settings: Settings, of: Harness): string | null => (of === "claude" ? settings.claude_path : null);

export function agentChoice(custom: CustomSubagents, agent: Agent): AgentChoice {
  return {
    on: custom[agent],
    models: custom[`${agent}_models`],
    edits: custom[`${agent}_edits`],
    catalog: custom[`${agent}_catalog`],
    cross_harness: custom[`${agent}_cross_harness`],
  };
}

export function subagentAccess(settings: Settings, of: Harness): SubagentAccess {
  if (of === "claude") return { ...settings.claude_subagents };
  const { on, edits, cross_harness } = agentChoice(settings.custom_subagents, of);
  return { on, edits, cross_harness };
}

/** Keeps a harness's last report under its key; true when it changed. An empty one never replaces a known one. */
function remember<T>(cache: Record<string, T[]>, key: string, report: T[]): Record<string, T[]> | null {
  if (report.length === 0 || isDeepStrictEqual(cache[key], report)) return null;
  return Object.fromEntries(Object.entries({ ...cache, [key]: report }).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Updates the cached permission modes for `harness`; returns `true` when the list actually changed. */
export function setHarnessModes(settings: Settings, of: Harness, modes: [string, string][]): boolean {
  const next = remember(settings.harness_modes, of, modes);
  if (next !== null) settings.harness_modes = next;
  return next !== null;
}

/**
 * Updates the cached slash commands for `harness`; returns `true` when the list actually changed. An empty list is
 * what an agent sends before it has loaded its commands, so it never replaces a known one.
 */
export function setHarnessCommands(settings: Settings, of: Harness, commands: Command[]): boolean {
  const next = remember(settings.harness_commands, of, commands);
  if (next !== null) settings.harness_commands = next;
  return next !== null;
}

/** The cached model catalog for `harness` (empty until its adapter or a live session reports models). */
export const harnessModels = (settings: Settings, of: Harness): AgentModel[] =>
  of === "claude" ? settings.claude_models : settings.custom_subagents[`${of}_catalog`];

/** Updates the cached model catalog for `harness`; returns `true` when the list actually changed. */
export function setHarnessModels(settings: Settings, of: Harness, models: AgentModel[]): boolean {
  if (isDeepStrictEqual(harnessModels(settings, of), models)) return false;
  if (of === "claude") settings.claude_models = models;
  else settings.custom_subagents[`${of}_catalog`] = models;
  return true;
}

/**
 * The models ticked for `harness` in Settings. For custom agents the same ticks are the subagents Claude Code gets
 * while "Allow use as subagents" is on.
 */
export const pickedModels = (settings: Settings, of: Harness): string[] =>
  of === "claude" ? settings.claude_picked : settings.custom_subagents[`${of}_models`];

/** One selectable model from an enabled harness. An empty `id` lets the harness pick its default. */
export interface CatalogModel {
  readonly harness: Harness;
  readonly id: string;
  readonly name: string;
  readonly efforts: Effort[] | null;
}

/** All selectable models across `enabled`. Harnesses that have not reported a live catalog contribute none. */
export function aggregatedModelsFor(settings: Settings, enabled: readonly Harness[]): CatalogModel[] {
  return HARNESSES.filter((h) => enabled.includes(h)).flatMap((h) => {
    const all = harnessModels(settings, h);
    const picked = pickedModels(settings, h);
    const every = !all.some((m) => picked.includes(m.id));
    return all
      .filter((m) => every || picked.includes(m.id))
      .map((m) => ({ harness: h, id: m.id, name: m.name, efforts: m.efforts }));
  });
}

/** Harnesses enabled by the user. All of them when none have been chosen yet. */
export function enabledHarnessesList(settings: Settings): Harness[] {
  const chosen = HARNESSES.filter((h) => settings.enabled_harnesses?.includes(h) === true);
  return chosen.length === 0 ? [...HARNESSES] : chosen;
}

export const harnessEnabled = (settings: Settings, of: Harness): boolean => enabledHarnessesList(settings).includes(of);

/** Whether `harness:model` is opted into closer nudging (failed-edit restarts and unverified-edit follow-ups). */
export const hasCloseNudges = (settings: Settings, of: Harness, model: string | null): boolean =>
  model !== null && model !== "" && settings.close_nudge_models.includes(`${of}:${model}`);
