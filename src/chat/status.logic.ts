/**
 * The line under the conversation: what the turn is doing and how long it has taken.
 *
 * Ported from the old app's `elements::format_duration` and `panels::ui::turn_status`: "Working…" with the elapsed
 * time and an Esc keycap while a turn runs, then "Worked for 42s" until the next turn starts. The row is quiet —
 * no spinner, no button — so it never competes with the message above it.
 */

/**
 * A duration as the old app wrote it: `<1s`, `42s`, `1m 12s`. No zero padding: "1m 2s", not "1m 02s" — the pair of
 * digits is only there because both units are read together.
 */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 1) return "<1s";
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/**
 * Whether the session's turn is still going. The host holds `turnStartedAt` from the moment it takes a message until
 * the turn is really over (a held turn included), so a turn waiting on the user's answer, which the row shows as
 * "needs you", is still running rather than done.
 */
export function turnIsRunning(status: string | undefined, turnStartedAt: number | null | undefined): boolean {
  return status === "working" || status === "starting" || (turnStartedAt !== null && turnStartedAt !== undefined);
}

export type TurnLine =
  | { kind: "working"; label: "Working…"; elapsed: string | null }
  | { kind: "done"; label: string }
  | null;

export interface TurnStatusInput {
  /** The agent is doing work right now. */
  busy: boolean;
  /** When the running turn started, as the host reported it. */
  startedAt: number | null;
  /** Now, so the caller decides when the line changes. */
  now: number;
  /** How long the last finished turn took, while nothing is running. */
  lastTurnMs: number | null;
  /**
   * A handoff or compaction notice owns the status while it runs: the notice already says what is happening, and
   * echoing "Working…" under it would say it twice.
   */
  noticeOwnsStatus?: boolean;
}

/** The status row's model, or null when the row draws nothing at all. */
export function turnStatusLine({
  busy,
  startedAt,
  now,
  lastTurnMs,
  noticeOwnsStatus = false,
}: TurnStatusInput): TurnLine {
  if (noticeOwnsStatus) return null;
  if (busy) {
    // A turn the host started before this client subscribed still has its start time; one it only says is running
    // gets the label without a number rather than a made-up zero.
    const elapsed = startedAt === null ? null : formatDuration(now - startedAt);
    return { kind: "working", label: "Working…", elapsed };
  }
  if (lastTurnMs === null) return null;
  return { kind: "done", label: `Worked for ${formatDuration(lastTurnMs)}` };
}

/**
 * Whether a notice in the conversation is a handoff or compaction still in flight — the case where the old app hid
 * the turn-status row.
 */
export function noticeOwnsStatus(notices: { active: boolean }[]): boolean {
  return notices.some((notice) => notice.active);
}
