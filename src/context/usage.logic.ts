import type { ContextUse } from "@/protocol/ContextUse";
import type { UsageWindow } from "@/protocol/UsageWindow";

/** The usage bars' numbers: a window's used share, and a session's context share. */

/** A window's used share as 0..1, for a bar's width. */
export function windowFraction(usedPct: number | null): number {
  if (usedPct === null || !Number.isFinite(usedPct)) return 0;
  return Math.min(1, Math.max(0, usedPct / 100));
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
}

const FIVE_HOUR = "five_hour";
const SEVEN_DAY = "seven_day";

/**
 * A harness's windows as footer rows, in the order the host sent them. The host names a split reading's windows
 * `<group>-five_hour` and labels them `<Group> 5-hour`, so the id says which column and the label which group.
 */
export function usagePools(windows: UsageWindow[]): UsagePool[] {
  const pools = new Map<string, UsagePool>();
  for (const window of windows) {
    const column = window.id.endsWith(FIVE_HOUR) ? "five" : window.id.endsWith(SEVEN_DAY) ? "seven" : null;
    if (column === null) continue;
    const prefix = window.id.slice(0, window.id.length - (column === "five" ? FIVE_HOUR : SEVEN_DAY).length);
    const key = prefix.replace(/-$/, "");
    const pool = pools.get(key) ?? { key, name: key === "" ? null : groupName(window.label), five: undefined, seven: undefined };
    pool[column] = window;
    pools.set(key, pool);
  }
  return [...pools.values()];
}

/** `Gemini Models 5-hour` → `Gemini Models`. */
function groupName(label: string): string {
  return label.replace(/\s+(5-hour|7-day)$/, "");
}
