/**
 * How a turn is going: whether it still runs, and the duration its header shows ("Working for 42s", "Worked for 1m
 * 3s"; `TurnHeader.tsx`). The duration is the old app's `elements::format_duration`.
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
