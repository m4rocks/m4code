import type { RateLimit, UsageLimits } from "../../store/limits.ts";
import { NUDGE_THRESHOLD, resetWindowChanged } from "./pace.ts";

/** A one-time warning that a working model is close to its usage limit. */
export interface UsageNudge {
  readonly windowLabel: string;
  readonly percentUsed: number;
  readonly remaining: readonly [low: number, high: number] | null;
  readonly message: string;
}

interface Sample {
  resetsAt: number | null;
  readonly startUtil: number;
  readonly startTokens: number;
  nudged: boolean;
}

const WINDOWS = [
  ["five_hour", "5-hour"],
  ["seven_day", "7-day"],
  ["subscription_month", "monthly"],
] as const;

/**
 * Follows how much of each window is used and how many tokens the session spent meanwhile, so the model hears once per
 * window about how long is left.
 */
export class RunwayTracker {
  readonly #samples = new Map<string, Sample>();

  /** The warning for the first window that crossed 90% and is not used up. Times are in milliseconds. */
  observe(usage: UsageLimits, tokens: number, autoHandoff: boolean, now: number): UsageNudge | null {
    for (const [key, label] of WINDOWS) {
      const limit = usage[key];
      const nudge = limit == null ? null : this.#window(key, label, limit, tokens, autoHandoff, now);
      if (nudge !== null) return nudge;
    }
    return null;
  }

  #sampleFor(key: string, limit: RateLimit, util: number, tokens: number): Sample {
    const known = this.#samples.get(key);
    const both = known?.resetsAt != null && limit.resets_at !== null;
    const reset = known !== undefined && (both ? resetWindowChanged(known.resetsAt ?? 0, limit.resets_at ?? 0) : util + 0.1 < known.startUtil);
    if (known !== undefined && !reset) {
      known.resetsAt ??= limit.resets_at;
      return known;
    }
    const sample = { resetsAt: limit.resets_at, startUtil: util, startTokens: tokens, nudged: false };
    this.#samples.set(key, sample);
    return sample;
  }

  #window(key: string, label: string, limit: RateLimit, tokens: number, autoHandoff: boolean, now: number): UsageNudge | null {
    if (limit.resets_at !== null && limit.resets_at <= now) {
      this.#samples.delete(key);
      return null;
    }
    if (limit.utilization === null) return null;
    const util = Math.fround(limit.utilization);
    const sample = this.#sampleFor(key, limit, util, tokens);
    if (util < NUDGE_THRESHOLD || util >= 1 || sample.nudged) return null;
    sample.nudged = true;
    const percentUsed = Math.min(Math.max(Math.round(util * 100), 90), 99);
    const remaining = remainingRange(util, sample.startUtil, Math.max(tokens - sample.startTokens, 0), tokens);
    const rate =
      remaining === null
        ? ""
        : `; at your current rate you will hit the limit in roughly ${formatTokens(remaining[0])}–${formatTokens(remaining[1])} tokens`;
    const next = autoHandoff
      ? "Auto-handoff will happen then, so wrap up your current step cleanly without leaving anything half-finished—you don't need to interrupt or switch models yourself."
      : "Wrap up your current step cleanly so nothing is left half-finished before the cutoff.";
    const message = `[m4code usage notice] You are approaching your ${label} usage limit (${percentUsed}% used${rate}). ${next}`;
    return { windowLabel: label, percentUsed, remaining, message };
  }
}

function remainingRange(util: number, startUtil: number, spent: number, total: number): [number, number] | null {
  const left = Math.max(1 - util, 0.005);
  let estimate: number;
  if (util - startUtil >= 0.01 && spent >= 1_000) estimate = (left / (util - startUtil)) * spent;
  else if (total >= 10_000 && util > 0.05) estimate = (left / util) * total;
  else return null;
  const low = roundTokens(Math.floor(estimate * 0.8));
  return [low, Math.max(roundTokens(Math.floor(estimate * 1.2)), low + 10_000)];
}

function roundTokens(tokens: number): number {
  const to = (step: number) => Math.floor((tokens + step / 2) / step) * step;
  if (tokens >= 1_000_000) return to(100_000);
  if (tokens >= 100_000) return to(50_000);
  if (tokens >= 10_000) return to(10_000);
  return Math.max(to(1_000), 1_000);
}

function formatTokens(tokens: number): string {
  if (tokens < 1_000_000) return `${Math.floor(tokens / 1_000)}k`;
  const millions = tokens / 1_000_000;
  return `${millions.toFixed(millions % 1 < 0.05 ? 0 : 1)}M`;
}
