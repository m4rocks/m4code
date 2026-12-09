import type { ContextUse } from "@/protocol/ContextUse";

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
