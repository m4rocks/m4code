/**
 * The composer's control bar: which config option a category is, how permissions read, what the
 * context gauge says, and what a session that has not started yet should default to.
 */
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Permission } from "@/protocol/Permission";
import type { Project } from "@/protocol/Project";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { WorktreeBase } from "@/protocol/WorktreeBase";
import { PERMISSIONS } from "@/settings/settings.logic";

const EFFORT_LABELS: Record<Effort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export function effortLabel(effort: Effort): string {
  return EFFORT_LABELS[effort];
}

/** The config option a category stands for: `model`, `thought_level`, `mode`, … */
export function configOption(state: ThreadState | null, category: string): ConfigOption | null {
  return state?.config.find((option) => option.category === category) ?? null;
}

/** The name of a choice value, for showing the current model or thinking level by its label; null when it is not offered. */
export function choiceName(option: ConfigOption | null, value: string | null): string | null {
  if (!option || value === null) return null;
  return option.choices.find(([id]) => id === value)?.[1] ?? null;
}

/** Harnesses that can actually run: enabled, initialized with models, and without a problem. */
export function availableHarnesses(harnesses: HarnessInfo[]): HarnessInfo[] {
  return harnesses.filter((info) => info.enabled && info.problem === null && info.models.length > 0);
}

export function harnessInfo(harnesses: HarnessInfo[], harness: Harness | null): HarnessInfo | null {
  return harnesses.find((info) => info.harness === harness) ?? null;
}

/** The draft's `projectId` when the user chose to start without a project. Null there means "not chosen yet". */
export const NO_PROJECT = "none";

/** The composer's state before a session exists. */
export interface NewSessionDraft {
  projectId: string | null;
  harness: Harness | null;
  model: string | null;
  effort: Effort | null;
  permission: Permission | null;
  /** Start the session in a worktree of its own, on a branch of its own. */
  worktree: boolean;
  /**
   * The worktree picked in the branch & worktree chip: an existing one's folder, or a new one's name (with
   * `worktree` set). Null starts in the project itself, or in an unnamed new worktree when `worktree` is set.
   */
  worktreeName: string | null;
  /** What a new worktree branches from. */
  worktreeBase: WorktreeBase;
}

/** The project used most recently, else the newest one, so the picker opens on something plausible. */
export function recentProjectId(projects: Project[], threads: ThreadSummary[]): string | null {
  const known = new Set(projects.map((project) => project.id));
  let latest: { projectId: string; at: number } | null = null;
  for (const thread of threads) {
    if (thread.projectId === null || !known.has(thread.projectId)) continue;
    if (!latest || thread.lastActivity > latest.at) latest = { projectId: thread.projectId, at: thread.lastActivity };
  }
  return latest?.projectId ?? [...projects].sort((a, b) => b.addedAt - a.addedAt)[0]?.id ?? null;
}

/**
 * What the new-session composer starts on. `preferred` is a target another part of the app asked for; it wins
 * over the most recently used project.
 */
export function initialNewSession(input: {
  projects: Project[];
  threads: ThreadSummary[];
  harnesses: HarnessInfo[];
  preferredProjectId?: string | null;
  /** The Settings defaults: the default agent (`harness`) and model (`new_session.model`). */
  harness: unknown;
  model: unknown;
  /** The Settings default (`new_session.permission_mode`). */
  permission: unknown;
}): NewSessionDraft {
  // A signed-out agent takes no message, so a signed-in one is the default. The Settings default agent wins when
  // it can run and is signed in; with no signed-in agent, a signed-out one is, even one that could never list its
  // models, so that the composer can offer its sign-in.
  const candidates = availableHarnesses(input.harnesses);
  const agent =
    candidates.find((info) => info.harness === input.harness && info.signedOut !== true) ??
    candidates.find((info) => info.signedOut !== true) ??
    input.harnesses.find((info) => info.enabled && info.signedOut === true) ??
    null;
  const preferred = input.preferredProjectId ?? null;
  const projectId =
    preferred !== null && input.projects.some((project) => project.id === preferred)
      ? preferred
      : recentProjectId(input.projects, input.threads);
  // The Settings default model wins when the agent offers it. Null keeps "Agent default": the draft names no
  // model, so the host applies its own default and, when that is null too, the agent its own. A default the
  // agent no longer offers falls back to its first model, named explicitly so the host cannot reapply it.
  const configured = typeof input.model === "string" && input.model !== "" ? input.model : null;
  const model =
    configured === null
      ? null
      : agent?.models.some((candidate) => candidate.id === configured)
        ? configured
        : (agent?.models[0]?.id ?? null);
  return {
    projectId,
    harness: agent?.harness ?? null,
    model,
    effort: null,
    permission: defaultPermission(agent, input.permission),
    worktree: false,
    worktreeName: null,
    worktreeBase: "main",
  };
}

/** Only offer effort presets reported for the selected model. */
export function modelEfforts(harness: HarnessInfo | null | undefined, model: string | null): Effort[] {
  return harness?.models.find((candidate) => candidate.id === model)?.efforts ?? [];
}

/**
 * The thinking level a new session starts at when none was picked: the Settings default where the harness offers
 * it, else Medium, else the middle of what it offers. A level is always named, so the model picker can say it and
 * the session runs at what it says.
 */
export function defaultEffort(harness: HarnessInfo | null | undefined, preferred: unknown, model: string | null = null): Effort | null {
  const offered = modelEfforts(harness, model);
  const wanted = (level: unknown) => offered.find((effort) => effort === level);
  return wanted(preferred) ?? wanted("medium") ?? offered[Math.floor(offered.length / 2)] ?? null;
}

/**
 * The Settings default where the harness offers it, else Auto where it can, so a fresh session can edit without a
 * prompt every time. The draft always names a mode, and the host takes it over its own default, so leaving the
 * Settings one out here would override it.
 */
export function defaultPermission(harness: HarnessInfo | null | undefined, preferred: unknown): Permission {
  const offered = harness?.permissions ?? PERMISSIONS;
  const wanted = (mode: unknown) => offered.find((permission) => permission === mode);
  return wanted(preferred) ?? wanted("auto") ?? offered[0] ?? "auto";
}
