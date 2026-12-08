import type { ThreadStatus } from "@/protocol/ThreadStatus";

/** Small, dependency-free formatting used across the chat view. Pure so it stays testable. */

/** How long a turn or a running tool has been going: `9s`, `1m 05s`, `2h 03m`. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** A finished tool's cost: `840ms`, `1.2s`, `3m 04s`. */
export function formatToolDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return formatElapsed(ms);
}

const STATUS_LABELS: Record<ThreadStatus, string> = {
  closed: "Closed",
  starting: "Starting",
  idle: "Idle",
  working: "Working",
  needsYou: "Needs you",
  failed: "Failed",
  limited: "Limited",
};

export function statusLabel(status: ThreadStatus): string {
  return STATUS_LABELS[status];
}

/** Whether a status means the agent is doing work right now. */
export function statusIsBusy(status: ThreadStatus | undefined): boolean {
  return status === "working" || status === "starting";
}
