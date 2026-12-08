/**
 * The composer's control bar: which config option a category is, how permissions and modes read, what the
 * context gauge says, and what a session that has not started yet should default to.
 */
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { ContextUse } from "@/protocol/ContextUse";
import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Permission } from "@/protocol/Permission";
import type { Project } from "@/protocol/Project";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

export interface PermissionChoice {
  value: Permission;
  label: string;
  detail: string;
}

/** The same words the host uses, so the chip and the agent agree on what a mode means. */
export const PERMISSION_CHOICES: PermissionChoice[] = [
  { value: "read-only", label: "Read-only", detail: "Read and plan without editing" },
  { value: "auto", label: "Auto", detail: "Let the adapter decide when to ask for approval" },
  { value: "full-access", label: "Full Access", detail: "Approve commands and edits without asking" },
];

export function permissionChoice(permission: Permission | null): PermissionChoice {
  return (
    PERMISSION_CHOICES.find((choice) => choice.value === permission) ??
    PERMISSION_CHOICES[1]
  );
}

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

/** The name of a choice value, for showing the current model or thinking level by its label. */
export function choiceName(option: ConfigOption | null, value: string | null): string | null {
  if (!option || value === null) return null;
  const found = option.choices.find(([id]) => id === value);
  return found ? found[1] : value;
}

/**
 * The agent's modes, from the ACP mode list or from a `mode` config option when the harness reports it there
 * instead. An empty list hides the control.
 */
export function modeChoices(state: ThreadState | null): Array<[string, string]> {
  if (!state) return [];
  if (state.modes.length > 0) return state.modes;
  return configOption(state, "mode")?.choices ?? [];
}

export function currentMode(state: ThreadState | null): string | null {
  if (!state) return null;
  return state.mode ?? configOption(state, "mode")?.current ?? null;
}

export function modeName(state: ThreadState | null): string | null {
  const current = currentMode(state);
  if (current === null) return null;
  const found = modeChoices(state).find(([id]) => id === current);
  return found ? found[1] : current;
}

export type ContextTone = "normal" | "warning" | "critical";

export interface ContextGauge {
  label: string;
  percent: number;
  tone: ContextTone;
}

/** "42k / 200k" and the share used; null when the harness reports no window. */
export function contextGauge(context: ContextUse | null): ContextGauge | null {
  if (!context || context.size <= 0) return null;
  const percent = Math.min(100, Math.max(0, Math.round((context.used / context.size) * 100)));
  const tone: ContextTone = percent >= 90 ? "critical" : percent >= 70 ? "warning" : "normal";
  return { label: `${formatTokens(context.used)} / ${formatTokens(context.size)}`, percent, tone };
}

/** 42_000 → "42k", 1_500_000 → "1.5M": the gauge is one chip, not a table. */
export function formatTokens(count: number): string {
  if (count < 1000) return String(Math.max(0, Math.round(count)));
  if (count < 1_000_000) {
    const thousands = count / 1000;
    return `${thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10}k`;
  }
  const millions = count / 1_000_000;
  return `${millions >= 10 ? Math.round(millions) : Math.round(millions * 10) / 10}M`;
}

/** Harnesses that can actually run: enabled, and without a problem such as a missing CLI or sign-in. */
export function availableHarnesses(harnesses: HarnessInfo[]): HarnessInfo[] {
  return harnesses.filter((info) => info.enabled && info.problem === null);
}

export function harnessInfo(harnesses: HarnessInfo[], harness: Harness | null): HarnessInfo | null {
  if (harness === null) return null;
  return harnesses.find((info) => info.harness === harness) ?? null;
}

/** The dot beside a harness name; opencode has no token of its own and reads as muted. */
export function harnessAccent(harness: Harness): string {
  switch (harness) {
    case "claude":
      return "bg-harness-claude";
    case "codex":
      return "bg-harness-codex";
    case "antigravity":
      return "bg-harness-antigravity";
    case "opencode":
      return "bg-muted-foreground";
  }
}

/** The composer's state before a session exists. */
export interface NewSessionDraft {
  projectId: string | null;
  harness: Harness | null;
  model: string | null;
  effort: Effort | null;
  permission: Permission | null;
  worktree: boolean;
  side: boolean;
}

/** The project used most recently, else the newest one, so the picker opens on something plausible. */
export function recentProjectId(projects: Project[], threads: ThreadSummary[]): string | null {
  if (projects.length === 0) return null;
  const known = new Set(projects.map((project) => project.id));
  let latest: { projectId: string; at: number } | null = null;
  for (const thread of threads) {
    if (thread.projectId === null || !known.has(thread.projectId)) continue;
    if (!latest || thread.lastActivity > latest.at) {
      latest = { projectId: thread.projectId, at: thread.lastActivity };
    }
  }
  if (latest) return latest.projectId;
  return projects.reduce((newest, project) =>
    project.addedAt > newest.addedAt ? project : newest,
  ).id;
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
}): NewSessionDraft {
  const available = availableHarnesses(input.harnesses);
  const harness = available[0] ?? null;
  const preferred = input.preferredProjectId ?? null;
  const projectId =
    preferred !== null && input.projects.some((project) => project.id === preferred)
      ? preferred
      : recentProjectId(input.projects, input.threads);
  return {
    projectId,
    harness: harness?.harness ?? null,
    model: harness?.models[0]?.id ?? null,
    effort: null,
    permission: defaultPermission(harness),
    worktree: false,
    side: false,
  };
}

/** Auto where the harness offers it, so a fresh session can edit without a prompt every time. */
export function defaultPermission(harness: HarnessInfo | null): Permission {
  const offered = harness?.permissions ?? PERMISSION_CHOICES.map((choice) => choice.value);
  if (offered.includes("auto")) return "auto";
  return offered[0] ?? "auto";
}
