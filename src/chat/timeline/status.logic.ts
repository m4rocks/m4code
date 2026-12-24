import type { Entry } from "@/protocol/Entry";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { childThreads, isSubagentActive, subagentPhaseOfStatus } from "@/subagent/subagent.logic";

import { liveFrom, type ActivityBlockData, type FoldInput } from "./fold.logic";

/**
 * How a turn is going: whether it still runs, what the one status at the end of the conversation says about it, and how
 * a duration is written. The duration is the old app's `elements::format_duration`.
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

/** What the status at the end of the conversation says; there is at most one, and none when nothing goes on. */
export type TimelineStatus =
  | { phase: "starting" }
  /** `work`: what was done since the conversation's last row. */
  | { phase: "working" | "thinking" | "permission" | "question"; startedAt: number | null; work: ActivityBlockData | null }
  | { phase: "review" }
  /** The turn is over and its subagents still work. */
  | { phase: "subagents"; agents: ThreadSummary[] };

export function timelineStatus(
  entries: ReadonlyArray<Entry>,
  input: FoldInput & {
    /** The running turn's work that is no row yet. */
    work?: ActivityBlockData | null;
    /** A message is on its way and the host has not started its turn. */
    sending: boolean;
    /** What the agent waits for the user about. */
    waiting: "permission" | "question" | null;
    threadId: string;
    threads: Record<string, ThreadSummary>;
  },
): TimelineStatus | null {
  const working = () => {
    const from = liveFrom(entries, input);
    const last = entries.at(-1);
    const thinking = from < entries.length && last !== undefined && "Thought" in last;
    return {
      phase: input.waiting ?? (thinking ? "thinking" as const : "working" as const),
      startedAt: input.turnStartedAt ?? null,
      work: input.work ?? null,
    };
  };
  if (input.waiting !== null) return working();
  if (input.sending && (input.turnStartedAt ?? null) === null) return { phase: "starting" };
  if (reviewing(entries)) return { phase: "review" };
  if (input.running) return working();
  const agents = childThreads(input.threadId, input.threads).filter((child) =>
    isSubagentActive(subagentPhaseOfStatus(child.status, child.statusReason)));
  return agents.length > 0 ? { phase: "subagents", agents } : null;
}

/** A completion review is under way: its notice is the last that is active. */
function reviewing(entries: ReadonlyArray<Entry>): boolean {
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    const entry = entries[at]!;
    if ("User" in entry) return false;
    if ("Notice" in entry && entry.Notice.event?.kind === "Review") return entry.Notice.event.active;
  }
  return false;
}
