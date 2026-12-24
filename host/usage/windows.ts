import type { Harness } from "@/protocol/Harness";
import type { Pace } from "@/protocol/Pace";
import type { UsageWindow } from "@/protocol/UsageWindow";

import { computePace, formatWindowSummary, PACE_FRESH_MAX_AGE_MS, type PaceWindow } from "../harness/limits/pace.ts";
import type { Pool } from "../harness/limits/pool.ts";
import type { UsageLimits } from "../store/limits.ts";
import type { StoredWindow } from "../store/usage.ts";
import { HARNESSES } from "../store/wire.ts";

/** Reading the stored usage windows: which ones a model spends from, how fast, and what is left. */

/** The windows these agents report. A month has no one length, so its reading carries it. */
export const WINDOWS = [
  { id: "five_hour", label: "5-hour", minutes: 5 * 60 },
  { id: "seven_day", label: "7-day", minutes: 7 * 24 * 60 },
  { id: "subscription_month", label: "Monthly", minutes: null },
] as const;

const slug = (name: string): string => name.replace(/[^a-zA-Z0-9]/gu, "-").toLowerCase().replace(/^-+|-+$/g, "");

/** Spending against the share of the window that has passed. A window that has reset, or whose reading belongs to another
 * window, has no pace: nothing compares with it. */
export const paceOf = (window: Pick<StoredWindow, "usedPct" | "resetsAt" | "durationMins">, now: number): Pace =>
  computePace(window.usedPct, window.resetsAt, window.durationMins, now)?.pace ?? { kind: "unknown" };

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** What clients draw: every window, in an order that does not move between readings. */
export function shownWindows(stored: readonly StoredWindow[], now: number): UsageWindow[] {
  const rank = (harness: string) => HARNESSES.indexOf(harness as Harness);
  return stored
    .filter((row) => rank(row.harness) >= 0)
    .toSorted((a, b) => rank(a.harness) - rank(b.harness) || compare(a.id, b.id))
    .map(({ harness, id, label, usedPct, resetsAt, durationMins, checkedAt }) => ({
      harness: harness as Harness,
      id,
      label,
      usedPct,
      resetsAt,
      windowDurationMins: durationMins,
      checkedAt,
      pace: paceOf({ usedPct, resetsAt, durationMins }, now),
    }));
}

/** A window of a group that names its models (`opencode-go/five_hour`): the others spend nothing from it. */
export const isScoped = (row: Pick<StoredWindow, "id">): boolean => row.id.includes("/");

/**
 * The windows a model spends from. An agent that keeps its limits by model group names the group before the window
 * (`claude-and-gpt-models-five_hour`). The most specific group that matches counts, and a reset is never taken from another
 * model's allowance.
 */
export function modelWindows(stored: readonly StoredWindow[], harness: Harness, model: string | null): readonly StoredWindow[] {
  const name = slug(model ?? "");
  const shared: StoredWindow[] = [];
  let matched: StoredWindow[] = [];
  let best = 0;
  for (const row of stored) {
    if (row.harness !== harness) continue;
    if (isScoped(row)) {
      if (model?.startsWith(row.id.slice(0, row.id.lastIndexOf("/") + 1))) shared.push(row);
      continue;
    }
    const cut = row.id.lastIndexOf("-");
    const group = cut < 0 ? "" : row.id.slice(0, cut).replace(/(?:-models)+$/, "");
    if (group === "") {
      shared.push(row);
      continue;
    }
    const matches = group.split("-and-").filter((part) => part !== "" && (name === part || name.startsWith(`${part}-`)));
    const specific = Math.max(0, ...matches.map((part) => part.length));
    if (specific === 0 || specific < best) continue;
    if (specific > best) matched = [];
    best = specific;
    matched.push(row);
  }
  return [...shared, ...matched];
}

const isWindow = (row: StoredWindow, id: string): boolean => row.id === id || row.id.endsWith(`-${id}`) || row.id.endsWith(`/${id}`);

/** The same windows as the runway warning reads them. */
export function limitsOf(stored: readonly StoredWindow[], harness: Harness, model: string | null): UsageLimits {
  const limits: UsageLimits = { five_hour: null, seven_day: null };
  for (const row of modelWindows(stored, harness, model)) {
    const limit = { utilization: row.usedPct === null ? null : Math.fround(row.usedPct / 100), resets_at: row.resetsAt, seen_at: row.checkedAt };
    if (isWindow(row, "five_hour")) limits.five_hour = limit;
    else if (isWindow(row, "seven_day")) limits.seven_day = limit;
    else if (isWindow(row, "subscription_month")) limits.subscription_month = limit;
  }
  return limits;
}

/** The same windows as the pace warning reads them. */
export const paceWindowsOf = (stored: readonly StoredWindow[], harness: Harness, model: string | null): PaceWindow[] =>
  modelWindows(stored, harness, model).flatMap(({ id, label, usedPct, resetsAt, durationMins, checkedAt }) =>
    usedPct === null ? [] : [{ id, label, usedPct, resetsAt, durationMins, checkedAt }],
  );

/** An agent's windows that are still running and were read within the hour. */
export const freshWindows = (stored: readonly StoredWindow[], harness: Harness, now: number): StoredWindow[] =>
  stored
    .filter((row) => row.harness === harness && row.usedPct !== null && (row.resetsAt === null || row.resetsAt > now) && now - row.checkedAt < PACE_FRESH_MAX_AGE_MS)
    .toSorted((a, b) => compare(a.id, b.id));

export const summaryOf = (rows: readonly StoredWindow[], now: number): string =>
  rows.map((row) => formatWindowSummary(row.label, row.usedPct ?? 0, row.resetsAt, row.durationMins, now)).join("; ");

/** Whether a window has enough left, and is not running out early, to hand work to. */
export function hasHeadroom(row: StoredWindow, now: number): boolean {
  const pace = paceOf(row, now);
  return (row.usedPct ?? 100) < 80 && (pace.kind === "ahead" ? pace.points : 0) < 15;
}

/** A complete reading as rows to store. An agent that splits its limits by model group gets a row for each group. */
export function rowsOf(harness: Harness, pools: readonly Pool[], now: number): StoredWindow[] {
  return pools.flatMap((pool) =>
    WINDOWS.flatMap(({ id, label, minutes }): StoredWindow[] => {
      const limit = pool.usage[id];
      if (limit == null || limit.utilization === null) return [];
      const prefix = pool.models ?? (pools.length > 1 ? `${slug(pool.name)}-` : "");
      // When the agent itself saw it, if it says so: a reading from an old log must not look fresh on every poll. Some say
      // it in seconds, some in milliseconds.
      const seen = limit.seen_at > 10_000_000_000 ? limit.seen_at : limit.seen_at * 1000;
      return [
        {
          harness,
          id: `${prefix}${id}`,
          label: prefix === "" ? label : `${pool.name} ${label}`,
          usedPct: percent(limit.utilization),
          resetsAt: limit.resets_at === null ? null : limit.resets_at * 1000,
          durationMins: limit.minutes ?? minutes,
          checkedAt: seen > 0 ? Math.min(seen, now) : now,
        },
      ];
    }),
  );
}

export const percent = (utilization: number): number => Math.min(Math.max(utilization * 100, 0), 100);
