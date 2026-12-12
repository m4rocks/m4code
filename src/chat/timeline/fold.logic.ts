import type { ToolCall } from "@/protocol/ToolCall";
import type { TurnSpan } from "@/protocol/TurnSpan";

import type { TimelineRow } from "./timeline.logic";

/**
 * Turns, each drawn the way a chat with an agent reads best: the user's message, one trace that holds everything the
 * agent did along the way (tools, thoughts and the words it wrote while working), and the last thing it said.
 *
 * What stays outside the trace, in the order it happened:
 * - Notices (compaction, usage limits, errors, stops, handoffs, fresh sessions) and subagent reports
 * - The agent's latest message, while it works as well as once it is done. A newer message takes its place and the
 *   older one goes into the trace. After a steer the agent answered, nothing before the steer stays out.
 */

export type ActivityStep =
  | { kind: "tool"; key: string; index: number; call: ToolCall }
  | { kind: "thought"; key: string; index: number; text: string }
  | { kind: "commentary"; key: string; index: number; text: string };

export interface ActivityBlockData {
  key: string;
  /** Expand key in `ExpandState` (`fold:<turnStart>`). */
  foldKey: string;
  steps: ActivityStep[];
  /** Still actively running: shows pulsing indicator, rolling live window, and ticking elapsed clock. */
  live: boolean;
  /** When the turn started, for the live elapsed clock; null when the host never sent one. */
  startedAt: number | null;
  /** Settled duration in ms; null when unknown or for older turns predating `TurnSpan`. */
  durationMs: number | null;
  /** The block is open, showing its flat step list. */
  expanded: boolean;
  /** The user stopped the turn. */
  stopped: boolean;
  /** The block's last step is a thought currently streaming. */
  streaming: boolean;
}

export type FoldedItem =
  | { kind: "row"; key: string; row: TimelineRow }
  | { kind: "activity"; key: string; block: ActivityBlockData };

export function foldKey(start: number): string {
  return `fold:${start}`;
}

export interface FoldInput {
  spans: ReadonlyArray<TurnSpan>;
  /** Entry timestamps, for a turn that began with a steer and has no run of its own. */
  timestamps?: ReadonlyArray<number | null>;
  /** The session's turn is running (the last turn is the live one). */
  running: boolean;
  /** The host's start for the running turn. */
  turnStartedAt: number | null;
  /** Whether an activity block is open. */
  isOpen: (key: string) => boolean;
  /** Show every activity block expanded (find in session is looking through them). */
  unfoldAll?: boolean;
}

function wasStopped(rows: TimelineRow[]): boolean {
  return rows.some((row) => row.kind === "notice" && !row.error && row.text.trim() === "Stopped.");
}

/** When the turn covering entries `[start, end)` ran: its own runs, or for a steer, from the steer to the end of the
 *  run it landed in. `durationMs` adds up the runs' own times, so a turn an agent started on its own twenty minutes
 *  after this one ended does not count the twenty minutes between them. */
export function turnTiming(
  start: number,
  end: number,
  spans: ReadonlyArray<TurnSpan>,
  timestamps: ReadonlyArray<number | null> = [],
): { startedAt: number | null; endedAt: number | null; durationMs: number | null } {
  const own = spans.filter((span) => span.entryIndex >= start && span.entryIndex < end);
  if (own.length > 0) {
    const startedAt = Math.min(...own.map((span) => span.startedAt));
    const ended = own.every((span) => span.endedAt !== null);
    const endedAt = ended ? Math.max(...own.map((span) => span.endedAt as number)) : null;
    const durationMs = ended
      ? own.reduce((sum, span) => sum + Math.max(0, (span.endedAt as number) - span.startedAt), 0)
      : null;
    return { startedAt, endedAt, durationMs };
  }
  const covering = [...spans].reverse().find((span) => span.entryIndex < start) ?? null;
  const steeredAt = timestamps[start] ?? null;
  if (covering === null || steeredAt === null) return { startedAt: null, endedAt: null, durationMs: null };
  const endedAt = covering.endedAt;
  return { startedAt: steeredAt, endedAt, durationMs: endedAt === null ? null : Math.max(0, endedAt - steeredAt) };
}

const hasText = (row: TimelineRow) => row.kind === "agent" && row.text.trim().length > 0;

/** Index of the agent row that stays outside the activity block as the turn's visible answer. */
function terminalAgentIndex(body: TimelineRow[]): number {
  for (let at = body.length - 1; at >= 0; at -= 1) {
    if (hasText(body[at]!)) return at;
  }
  return -1;
}

export function foldTurns(rows: TimelineRow[], input: FoldInput): FoldedItem[] {
  // Each user message starts a turn; whatever comes before the first one is a turn of its own.
  const turns: TimelineRow[][] = [];
  for (const row of rows) {
    if (row.kind === "user" || turns.length === 0) turns.push([]);
    turns[turns.length - 1]!.push(row);
  }

  const out: FoldedItem[] = [];
  turns.forEach((turn, at) => {
    const opener = turn[0]!.kind === "user" ? turn[0]! : null;
    const body = opener === null ? turn : turn.slice(1);
    const start = turn[0]!.index;
    const next = turns[at + 1];
    const end = next === undefined ? Number.POSITIVE_INFINITY : next[0]!.index;
    const timing = turnTiming(start, end, input.spans, input.timestamps);
    // A run with no end is still going, whichever turn it sits in.
    const open = timing.startedAt !== null && timing.endedAt === null;
    // The last turn is the live one only once the host has started it: a session that is still starting, with the
    // message waiting in its queue, has not reopened the turn before it.
    const live = input.running && at === turns.length - 1 && (input.turnStartedAt !== null || open);

    if (opener !== null) out.push({ kind: "row", key: opener.key, row: opener });

    // Words written before a steer are not the turn's answer when the agent wrote more after it.
    const steeredPast =
      next !== undefined && next[0]!.kind === "user" && next[0]!.origin?.kind === "steer" && next.some(hasText);
    const answer = steeredPast ? -1 : terminalAgentIndex(body);

    const steps: ActivityStep[] = [];
    const outside: TimelineRow[] = [];
    body.forEach((row, idx) => {
      if (row.kind === "notice" || row.kind === "report" || row.kind === "boundary" || row.kind === "user" || idx === answer) {
        outside.push(row);
      } else if (row.kind === "agent") {
        if (hasText(row)) steps.push({ kind: "commentary", key: row.key, index: row.index, text: row.text });
      } else if (row.kind === "work") {
        for (const item of row.items) {
          steps.push(
            item.kind === "tool"
              ? { kind: "tool", key: `tool-${item.call.id}`, index: item.index, call: item.call }
              : { kind: "thought", key: `thought-${item.index}`, index: item.index, text: item.text },
          );
        }
      }
    });

    if (live || steps.length > 0) {
      const key = `turn-${start}`;
      const fk = foldKey(start);
      const lastStep = steps[steps.length - 1];
      out.push({
        kind: "activity",
        key,
        block: {
          key,
          foldKey: fk,
          steps,
          live,
          startedAt: live ? (input.turnStartedAt ?? (open ? timing.startedAt : null)) : timing.startedAt,
          durationMs: live ? null : timing.durationMs,
          expanded: input.unfoldAll === true || input.isOpen(fk),
          stopped: wasStopped(body),
          streaming: live && lastStep?.kind === "thought" && body[body.length - 1]?.kind === "work",
        },
      });
    }
    for (const row of outside) out.push({ kind: "row", key: row.key, row });
  });

  return out;
}
