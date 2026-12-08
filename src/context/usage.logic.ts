import type { ContextUse } from "@/protocol/ContextUse";
import type { Pace } from "@/protocol/Pace";
import type { SpendDay } from "@/protocol/SpendDay";

/**
 * The Usage section's numbers: how a window's pace reads, what a day of spending adds up to, and the points of
 * the spend sparkline.
 */

export type PaceTone = "muted" | "success" | "warning";

export interface PaceReading {
  text: string;
  tone: PaceTone;
}

/**
 * Spending compared with the share of the window that has passed. Ahead is the one worth noticing: the window
 * will run out before it reopens. Behind is the calm case, and the deadband already covers small wobbles.
 */
export function paceReading(pace: Pace): PaceReading | null {
  switch (pace.kind) {
    case "unknown":
      return null;
    case "onPace":
      return { text: "on pace", tone: "muted" };
    case "ahead":
      return { text: `${points(pace.points)} ahead`, tone: "warning" };
    case "behind":
      return { text: `${points(pace.points)} behind`, tone: "success" };
  }
}

function points(count: number): string {
  return `${count} ${count === 1 ? "pt" : "pts"}`;
}

/** A window's used share as 0..1, for a bar's width. */
export function windowFraction(usedPct: number | null): number {
  if (usedPct === null || !Number.isFinite(usedPct)) return 0;
  return Math.min(1, Math.max(0, usedPct / 100));
}

/** Near the limit the bar turns to the warning color; below it stays neutral. */
export function windowTone(usedPct: number | null): "primary" | "warning" {
  if (usedPct === null || !Number.isFinite(usedPct)) return "primary";
  return usedPct >= 90 ? "warning" : "primary";
}

/** The thread's context share, or `null` until the harness reports one. */
export function contextFraction(context: ContextUse | null): number | null {
  if (context === null || context.size <= 0) return null;
  return Math.min(1, Math.max(0, context.used / context.size));
}

export interface SpendPoint {
  /** The host's own day key, kept as-is for the tooltip. */
  day: string;
  costUsd: number | null;
  tokens: number;
}

/** One point a day: the host reports a row per harness, so the section adds them up. */
export function spendSeries(days: SpendDay[]): SpendPoint[] {
  const merged = new Map<string, { costUsd: number | null; tokens: number }>();
  for (const entry of days) {
    const current = merged.get(entry.day) ?? { costUsd: null, tokens: 0 };
    const cost = entry.costUsd === null ? current.costUsd : (current.costUsd ?? 0) + entry.costUsd;
    merged.set(entry.day, {
      costUsd: cost,
      tokens: current.tokens + entry.inputTokens + entry.outputTokens + entry.cachedTokens,
    });
  }
  return [...merged.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([day, totals]) => ({ day, costUsd: totals.costUsd, tokens: totals.tokens }));
}

/** Dollars when the host priced the spend, tokens otherwise: the two are never mixed on one sparkline. */
export function spendMetric(points: SpendPoint[]): "cost" | "tokens" {
  return points.some((point) => point.costUsd !== null) ? "cost" : "tokens";
}

export function spendValues(points: SpendPoint[], metric: "cost" | "tokens"): number[] {
  return points.map((point) => (metric === "cost" ? (point.costUsd ?? 0) : point.tokens));
}

export interface Sparkline {
  /** `M…L…` through every point, in the given box. */
  line: string;
  /** The same shape closed down to the baseline, for a faint fill. */
  area: string;
  max: number;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** An SVG line over `values`, normalized against the largest value; flat data sits on the baseline. */
export function sparkline(values: number[], width: number, height: number): Sparkline {
  if (values.length === 0 || width <= 0 || height <= 0) return { line: "", area: "", max: 0 };
  const max = Math.max(...values, 0);
  const step = values.length === 1 ? 0 : width / (values.length - 1);
  const points = values.map((value, index) => {
    const x = round(values.length === 1 ? width / 2 : index * step);
    const y = round(max <= 0 ? height : height - (Math.max(0, value) / max) * height);
    return `${x},${y}`;
  });
  const line = points.map((point, index) => `${index === 0 ? "M" : "L"}${point}`).join(" ");
  const first = points[0] ?? "0,0";
  const last = points[points.length - 1] ?? "0,0";
  const firstX = first.split(",")[0] ?? "0";
  const lastX = last.split(",")[0] ?? "0";
  return { line, area: `${line} L${lastX},${height} L${firstX},${height} Z`, max };
}
