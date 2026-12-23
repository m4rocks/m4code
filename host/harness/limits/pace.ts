import type { Pace } from "@/protocol/Pace";

/** Spending set against the clock: how far ahead of, or behind, the passed share of a usage window it is. */

/** Spending within this many percentage points of the window's elapsed share counts as on pace. */
export const PACE_DEADBAND = 5;

/** Maximum age of a stored usage reading considered fresh enough for pace notices and model summaries. */
export const PACE_FRESH_MAX_AGE_MS = 60 * 60 * 1000;

/** Utilization at which m4code tells a working model about its remaining tokens. Readings are stored as 32-bit floats,
 * so what they are compared with is one too. */
export const NUDGE_THRESHOLD = Math.fround(0.9);

/** Minimum share used before an early pace warning, avoiding noise in the first minutes of a window. */
const EARLY_MIN_USED = 20;
/** Percentage points ahead of elapsed window time that trigger the early pace warning. */
const EARLY_AHEAD = 10;
/** Percentage points ahead that trigger one escalated reminder if pacing keeps accelerating. */
const ESCALATE_AHEAD = 25;
/** High utilization paired with a smaller ahead margin for an escalated reminder. */
const ESCALATE_HIGH_USED = 70;
const ESCALATE_HIGH_AHEAD = 15;

/**
 * Drift allowed when comparing reset times for the same quota window, in milliseconds. Providers like Codex compute it
 * from the remaining seconds, so consecutive readings of one window differ by a second or a few.
 */
const RESET_TOLERANCE_MS = 5 * 60 * 1000;

/** Whether two reset times belong to different quota windows. */
export function resetWindowChanged(before: number, after: number): boolean {
  return Math.abs(after - before) >= RESET_TOLERANCE_MS;
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

export interface PaceReading {
  readonly elapsedPct: number;
  readonly pace: Pace;
}

/** Spending against the share of the window that has passed. Null when any input is missing, the window has reset, or
 * the reading belongs to another window. */
export function computePace(usedPct: number | null, resetsAt: number | null, durationMins: number | null, now: number): PaceReading | null {
  if (usedPct === null || resetsAt === null || durationMins === null) return null;
  const length = durationMins * 60_000;
  const startsAt = resetsAt - length;
  if (length <= 0 || now >= resetsAt || now < startsAt) return null;
  const elapsedPct = clamp(((now - startsAt) / length) * 100, 0, 100);
  const points = usedPct - elapsedPct;
  if (Math.abs(points) <= PACE_DEADBAND) return { elapsedPct, pace: { kind: "onPace" } };
  return { elapsedPct, pace: points > 0 ? { kind: "ahead", points } : { kind: "behind", points: -points } };
}

/** Countdown to a window's reset, such as `45m`, `3h 54m` or `2d 4h`; null once it has passed. */
export function formatResetIn(resetsAt: number | null, now: number): string | null {
  if (resetsAt === null || resetsAt <= now) return null;
  const minutes = Math.max(Math.floor((resetsAt - now) / 60_000), 1);
  const both = (big: number, bigUnit: string, small: number, smallUnit: string) =>
    small === 0 ? `${big}${bigUnit}` : `${big}${bigUnit} ${small}${smallUnit}`;
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return both(Math.floor(minutes / 60), "h", minutes % 60, "m");
  return both(Math.floor(minutes / 1440), "d", Math.floor((minutes % 1440) / 60), "h");
}

/** One usage window in a few words, for prompts and `list_models`. */
export function formatWindowSummary(label: string, usedPct: number, resetsAt: number | null, durationMins: number | null, now: number): string {
  const parts: string[] = [];
  const reading = computePace(usedPct, resetsAt, durationMins, now);
  if (reading !== null) {
    const elapsed = `${clamp(Math.round(reading.elapsedPct), 0, 100)}% elapsed`;
    const { pace } = reading;
    if (pace.kind === "ahead") parts.push(`${elapsed}, +${Math.round(pace.points)} pts ahead`);
    else if (pace.kind === "behind") parts.push(`${elapsed}, ${Math.round(pace.points)} pts behind`);
    else if (pace.kind === "onPace") parts.push(`${elapsed}, on pace`);
  }
  const until = formatResetIn(resetsAt, now);
  if (until !== null) parts.push(`resets in ${until}`);
  const used = `${label}: ${clamp(Math.round(usedPct), 0, 100)}% used`;
  return parts.length === 0 ? used : `${used} (${parts.join(", ")})`;
}

/** One active usage window, as `PaceTracker` reads it. */
export interface PaceWindow {
  readonly id: string;
  readonly label: string;
  readonly usedPct: number;
  readonly resetsAt: number | null;
  readonly durationMins: number | null;
  readonly checkedAt: number;
}

/** What another permitted subagent harness has left, so the agent can decide whether to hand work to it. */
export interface PeerUsage {
  readonly harnessKey: string;
  readonly harnessName: string;
  readonly summary: string;
  readonly hasHeadroom: boolean;
  readonly knownUsage: boolean;
}

/** A pace warning, sent before a session nears the wall so the agent has time to save quota. */
export interface PaceNudge {
  readonly windowLabel: string;
  readonly percentUsed: number;
  readonly aheadPoints: number;
  readonly escalated: boolean;
  /** The line the timeline shows. */
  readonly notice: string;
  /** What the agent is told. */
  readonly message: string;
  /** What `commit` marks as told. */
  readonly told: readonly Told[];
}

interface Told {
  readonly id: string;
  readonly resetsAt: number;
  readonly level: number;
}

const QUIET = 0;
const EARLY = 1;
const ESCALATED = 2;

const aheadOf = (reading: PaceReading) => (reading.pace.kind === "ahead" ? reading.pace.points : 0);

function levelOf(usedPct: number, reading: PaceReading): number {
  const points = aheadOf(reading);
  // From 90% on, the runway warning takes over.
  if (usedPct >= NUDGE_THRESHOLD * 100 || points === 0) return QUIET;
  if (points >= ESCALATE_AHEAD || (usedPct >= ESCALATE_HIGH_USED && points >= ESCALATE_HIGH_AHEAD)) return ESCALATED;
  return usedPct >= EARLY_MIN_USED && points >= EARLY_AHEAD ? EARLY : QUIET;
}

function tagOf(peer: PeerUsage): string {
  if (peer.hasHeadroom) return peer.knownUsage ? "headroom" : "available";
  return peer.knownUsage ? "low/ahead" : "usage unknown";
}

const KEEP_GOING =
  "\n\nKeep completing the user's task thoroughly — do not stop early, skip verification, or switch this session's model on your own. To stretch remaining quota and improve pacing:\n" +
  "- Prefer targeted LSP/symbol lookups, scout_context, and focused reads over broad file dumps or repeated retries.";
const OFFLOAD =
  "\n- Consider offloading self-contained research, implementation, or verification subtasks via `spawn_subagent` (or `scout_context` / `offload_fix`) to a permitted harness marked [headroom] or [available] above. Call `list_models` to see available models and live pace.";

function paceMessage(harnessName: string, windows: readonly PaceWindow[], peers: readonly PeerUsage[], now: number): string {
  const summary = windows
    .filter((window) => (window.resetsAt === null || window.resetsAt > now) && now - window.checkedAt < PACE_FRESH_MAX_AGE_MS)
    .map((window) => formatWindowSummary(window.label, window.usedPct, window.resetsAt, window.durationMins, now))
    .join("; ");
  let message = `[m4code usage notice] Your ${harnessName} subscription is spending ahead of pace — ${summary}.`;
  if (peers.length > 0) {
    const rank = (peer: PeerUsage) => (peer.hasHeadroom ? 0 : 2) + (peer.knownUsage ? 0 : 1);
    const lines = [...peers].sort((a, b) => rank(a) - rank(b)).map((peer) => `- ${peer.harnessName} (\`${peer.harnessKey}\`) [${tagOf(peer)}]: ${peer.summary}`);
    message += `\n\nOther permitted subagent harnesses:\n${lines.join("\n")}`;
  }
  message += KEEP_GOING;
  return peers.some((peer) => peer.hasHeadroom) ? message + OFFLOAD : message;
}

/**
 * Follows each window's pace, so a session is warned early when spending outruns the clock, at most once more per
 * window if it gets worse, and again after a reset.
 */
export class PaceTracker {
  readonly #told = new Map<string, Told>();

  /**
   * The warning these windows call for now, if one reached a level the agent has not been told about. Nothing counts as
   * told until `commit`, once it was delivered.
   */
  evaluate(harnessName: string, windows: readonly PaceWindow[], peers: readonly PeerUsage[], now: number): PaceNudge | null {
    const fresh: { window: PaceWindow; reading: PaceReading; told: Told }[] = [];
    for (const window of windows) {
      const { id, resetsAt } = window;
      if (resetsAt !== null && resetsAt <= now) {
        this.#told.delete(id);
        continue;
      }
      const reading = now - window.checkedAt >= PACE_FRESH_MAX_AGE_MS ? null : computePace(window.usedPct, resetsAt, window.durationMins, now);
      if (reading === null || resetsAt === null) continue;
      const before = this.#told.get(id);
      if (before !== undefined && resetWindowChanged(before.resetsAt, resetsAt)) this.#told.delete(id);
      const level = levelOf(window.usedPct, reading);
      if (level > (this.#told.get(id)?.level ?? QUIET)) fresh.push({ window, reading, told: { id, resetsAt, level } });
    }
    // The most severe window, and the one furthest ahead among equals.
    let trigger = fresh[0];
    if (trigger === undefined) return null;
    for (const next of fresh) {
      const worse = next.told.level - trigger.told.level || aheadOf(next.reading) - aheadOf(trigger.reading);
      if (worse >= 0) trigger = next;
    }
    const label = trigger.window.label;
    const aheadPoints = Math.max(Math.round(aheadOf(trigger.reading)), 1);
    const percentUsed = clamp(Math.round(trigger.window.usedPct), 0, 99);
    const escalated = trigger.told.level === ESCALATED;
    const numbers = `(+${aheadPoints} pts on ${label}, ${percentUsed}% used)`;
    return {
      windowLabel: label,
      percentUsed,
      aheadPoints,
      escalated,
      notice: escalated ? `Usage pacing is running high ${numbers} — reminded the agent.` : `Usage pacing is ahead ${numbers} — told the agent.`,
      message: paceMessage(harnessName, windows, peers, now),
      // Every window that calls for it now counts as told together, so two windows ahead at once give one warning.
      told: fresh.map((entry) => entry.told),
    };
  }

  /** The warning was delivered: the same level does not fire again in this window. */
  commit(nudge: PaceNudge): void {
    for (const told of nudge.told) {
      const before = this.#told.get(told.id);
      if (before === undefined || resetWindowChanged(before.resetsAt, told.resetsAt)) this.#told.set(told.id, told);
      else if (told.level > before.level) this.#told.set(told.id, { ...before, level: told.level });
    }
  }
}
