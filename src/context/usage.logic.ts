import type { ContextUse } from "@/protocol/ContextUse";
import type { Harness } from "@/protocol/Harness";
import type { Pace } from "@/protocol/Pace";
import type { UsageWindow } from "@/protocol/UsageWindow";

/** The usage bars' numbers: a window's used share, its pacing against time, and a session's context share. */

const MINUTE_MS = 60_000;
/** Spending within this many points of the window's elapsed share counts as on pace. */
const PACE_DEADBAND = 5;

/** A window's used share as 0..1, for a bar's width. */
export function windowFraction(usedPct: number | null): number {
  if (usedPct === null || !Number.isFinite(usedPct)) return 0;
  return Math.min(1, Math.max(0, usedPct / 100));
}

/** Share of the usage window that has elapsed in `0..1`, or `null` when the window has no active clock. */
export function windowElapsedShare(window: UsageWindow, now: number): number | null {
  if (window.resetsAt === null || window.resetsAt <= 0 || window.windowDurationMins === null) return null;
  const length = window.windowDurationMins * MINUTE_MS;
  if (length <= 0) return null;
  const startsAt = window.resetsAt - length;
  if (now >= window.resetsAt || now < startsAt) return null;
  return Math.min(1, Math.max(0, (now - startsAt) / length));
}

/** Position of the even-pace mark inside a bar as `0..100`, matching either the used or remaining view. */
export function windowPaceMark(window: UsageWindow, now: number, left: boolean): number | null {
  const elapsed = windowElapsedShare(window, now);
  if (elapsed === null) return null;
  return (left ? 1 - elapsed : elapsed) * 100;
}

/** Spending against the share of the window that has passed, recomputed live against `now`. */
export function windowPace(window: UsageWindow, now: number): Pace {
  if (window.usedPct === null || !Number.isFinite(window.usedPct)) return { kind: "unknown" };
  const elapsed = windowElapsedShare(window, now);
  if (elapsed === null) return { kind: "unknown" };
  const points = window.usedPct - elapsed * 100;
  if (Math.abs(points) <= PACE_DEADBAND) return { kind: "onPace" };
  return points > 0 ? { kind: "ahead", points } : { kind: "behind", points: -points };
}

/** The thread's context share, or `null` until the harness reports one. */
export function contextFraction(context: ContextUse | null): number | null {
  if (context === null || context.size <= 0) return null;
  return Math.min(1, Math.max(0, context.used / context.size));
}

/**
 * One row of the usage footer: a harness's whole reading, or one of the model groups an adapter splits its limits
 * into (Antigravity's "Gemini Models" and "Claude and GPT models"), each with its five-hour and seven-day window.
 */
export interface UsagePool {
  key: string;
  /** The group's name, or null for a harness that reports one set of limits. */
  name: string | null;
  five: UsageWindow | undefined;
  seven: UsageWindow | undefined;
  month: UsageWindow | undefined;
}

const FIVE_HOUR = "five_hour";
const SEVEN_DAY = "seven_day";
const COLUMNS = [["five", FIVE_HOUR], ["seven", SEVEN_DAY], ["month", "subscription_month"]] as const;

/**
 * A harness's windows as footer rows, in the order the host sent them. The host names a split reading's windows
 * `<group>-five_hour` and labels them `<Group> 5-hour`, so the id says which column and the label which group.
 */
export function usagePools(windows: UsageWindow[]): UsagePool[] {
  const pools = new Map<string, UsagePool>();
  for (const window of windows) {
    const found = COLUMNS.find(([, id]) => window.id.endsWith(id));
    if (found === undefined) continue;
    const [column, id] = found;
    const key = window.id.slice(0, -id.length).replace(/[-/]$/, "");
    const pool = pools.get(key) ?? { key, name: key === "" ? null : groupName(window.label), five: undefined, seven: undefined, month: undefined };
    pool[column] = window;
    pools.set(key, pool);
  }
  return [...pools.values()];
}

/** `Gemini Models 5-hour` → `Gemini Models`. */
function groupName(label: string): string {
  return label.replace(/\s+(5-hour|7-day|Monthly)$/, "");
}

/** The window that will stop an agent first, of the model group with the most room: what choosing it would run into. */
export interface AgentRoom {
  used: number;
  resetsAt: number | null;
  window: UsageWindow;
}

/** Whether a model spends from a window. One that names its models (`opencode-go/five_hour`) is no other's limit. */
const spendsFrom = (window: UsageWindow, model: string): boolean =>
  !window.id.includes("/") || model.startsWith(window.id.slice(0, window.id.lastIndexOf("/") + 1));

/** Of all the agent's windows, or with `model` of those that model spends from. */
export function agentRoom(windows: readonly UsageWindow[], harness: Harness, now: number, model?: string): AgentRoom | null {
  const live = windows.filter(
    (window) => window.harness === harness && window.usedPct !== null && (!window.resetsAt || window.resetsAt > now) && (model === undefined || spendsFrom(window, model)),
  );
  const tightest = usagePools(live).flatMap((pool): AgentRoom[] => {
    const held = [pool.five, pool.seven, pool.month].filter((window) => window !== undefined);
    if (held.length === 0) return [];
    const worst = held.reduce((a, b) => ((b.usedPct ?? 0) > (a.usedPct ?? 0) ? b : a));
    return [{ used: Math.round(windowFraction(worst.usedPct) * 100), resetsAt: worst.resetsAt || null, window: worst }];
  });
  return tightest.length === 0 ? null : tightest.reduce((a, b) => (b.used < a.used ? b : a));
}

/** `62% left` or `38% used`, as the sidebar's meters are set to read; a spent window says when it is back. */
export function roomLabel(room: Pick<AgentRoom, "used" | "resetsAt">, left: boolean, at: (time: number) => string): string {
  if (room.used >= 100) return room.resetsAt === null ? "At limit" : `At limit until ${at(room.resetsAt)}`;
  return left ? `${100 - room.used}% left` : `${room.used}% used`;
}
