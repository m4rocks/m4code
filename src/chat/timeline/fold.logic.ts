import type { ToolCall } from "@/protocol/ToolCall";
import type { TurnSpan } from "@/protocol/TurnSpan";

import { toolCallIsLive, type TimelineRow } from "./timeline.logic";

/**
 * Turns, organized into single-layer Activity Blocks.
 *
 * Every user message opens a turn. Tool calls and thoughts (plus mid-turn agent commentary in `"single"` layout)
 * belong to an `ActivityBlockData` item rather than nested `TurnHeader → RunRow → ToolCard` wrappers.
 *
 * What never hides inside an activity block:
 * - Notices (compaction, usage limits, errors, stops, handoffs, fresh sessions)
 * - Subagent report cards
 * - The agent's final answer, unless the user steered after it and the agent wrote more since
 * - While a run is going, and in `"split"` layout, every agent message: text that appeared outside never jumps into
 *   a block mid-run; the turn folds once, when its run ends
 */

export type ActivityLayout = "single" | "split";

export type ActivityStep =
  | { kind: "tool"; key: string; index: number; call: ToolCall }
  | { kind: "thought"; key: string; index: number; text: string }
  | { kind: "commentary"; key: string; index: number; text: string };

export interface ActivityBlockData {
  key: string;
  /** Expand key in `ExpandState` (`fold:<turnStart>` or `fold:<turnStart>:<segment>`). */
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
  | { kind: "activity"; key: string; block: ActivityBlockData }
  | { kind: "waiting"; key: string; startedAt: number | null; label: string };

export function foldKey(start: number, segment = 0): string {
  return segment === 0 ? `fold:${start}` : `fold:${start}:${segment}`;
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
  /** `"single"` folds mid-turn commentary into the turn's block; `"split"` keeps every agent message outside. */
  layout?: ActivityLayout;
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

function sumStepElapsedMs(steps: ActivityStep[]): number | null {
  let sum = 0;
  let any = false;
  for (const step of steps) {
    if (step.kind === "tool" && step.call.details?.elapsed_ms !== null && step.call.details?.elapsed_ms !== undefined) {
      sum += Math.max(0, step.call.details.elapsed_ms);
      any = true;
    }
  }
  return any ? sum : null;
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
  const layout: ActivityLayout = input.layout ?? "single";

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
    const liveStartedAt = input.turnStartedAt ?? (open ? timing.startedAt : null);

    if (opener !== null) out.push({ kind: "row", key: opener.key, row: opener });

    if (body.length === 0) {
      if (live) {
        const fk = foldKey(start);
        out.push({
          kind: "activity",
          key: `turn-${start}`,
          block: {
            key: `turn-${start}`,
            foldKey: fk,
            steps: [],
            live: true,
            startedAt: liveStartedAt,
            durationMs: null,
            expanded: false,
            stopped: false,
            streaming: false,
          },
        });
      }
      return;
    }

    const stopped = wasStopped(body);
    // While a run is going (this turn's, or the one a steer landed in), every agent message stays where it appeared.
    const keepAllAgentOutside = layout === "split" || live || open;
    // Words written before a steer are not the turn's answer when the agent wrote more after it.
    const steeredPast =
      next !== undefined && next[0]!.kind === "user" && next[0]!.origin?.kind === "steer" && next.some(hasText);
    const terminal = keepAllAgentOutside || steeredPast ? -1 : terminalAgentIndex(body);

    type RawItem =
      | { kind: "row"; row: TimelineRow }
      | { kind: "steps"; steps: ActivityStep[] };

    const segments: RawItem[] = [];
    let pendingSteps: ActivityStep[] = [];

    const flushSteps = () => {
      if (pendingSteps.length === 0) return;
      segments.push({ kind: "steps", steps: pendingSteps });
      pendingSteps = [];
    };

    body.forEach((row, idx) => {
      if (row.kind === "notice" || row.kind === "report" || row.kind === "boundary" || row.kind === "user") {
        flushSteps();
        segments.push({ kind: "row", row });
        return;
      }
      if (row.kind === "agent") {
        if (keepAllAgentOutside || idx === terminal) {
          flushSteps();
          segments.push({ kind: "row", row });
          return;
        }
        if (row.text.trim().length > 0) {
          pendingSteps.push({
            kind: "commentary",
            key: row.key,
            index: row.index,
            text: row.text,
          });
        }
        return;
      }
      // `row.kind === "work"`: flatten its items directly into the activity segment (no RunRow layer).
      for (const item of row.items) {
        if (item.kind === "tool") {
          pendingSteps.push({
            kind: "tool",
            key: `tool-${item.call.id}`,
            index: item.index,
            call: item.call,
          });
        } else {
          pendingSteps.push({
            kind: "thought",
            key: `thought-${item.index}`,
            index: item.index,
            text: item.text,
          });
        }
      }
    });
    flushSteps();

    const activityCount = segments.filter((seg) => seg.kind === "steps").length;
    let lastNonBoundarySeg = -1;
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const seg = segments[i]!;
      if (seg.kind === "row" && seg.row.kind === "boundary") continue;
      lastNonBoundarySeg = i;
      break;
    }

    let activityOrdinal = 0;
    segments.forEach((seg, segIdx) => {
      if (seg.kind === "row") {
        out.push({ kind: "row", key: seg.row.key, row: seg.row });
        return;
      }
      const key = activityOrdinal === 0 ? `turn-${start}` : `turn-${start}-${activityOrdinal}`;
      const fk = foldKey(start, activityOrdinal);
      activityOrdinal += 1;

      const hasLiveTool = seg.steps.some((step) => step.kind === "tool" && toolCallIsLive(step.call));
      const segmentLive = live && (hasLiveTool || segIdx === lastNonBoundarySeg);
      const lastStep = seg.steps[seg.steps.length - 1];
      const streaming = segmentLive && lastStep?.kind === "thought";
      const durationMs = segmentLive
        ? null
        : activityCount === 1
          ? (timing.durationMs ?? sumStepElapsedMs(seg.steps))
          : sumStepElapsedMs(seg.steps);
      const expanded = input.unfoldAll === true || input.isOpen(fk);

        out.push({
          kind: "activity",
          key,
          block: {
            key,
            foldKey: fk,
            steps: seg.steps,
            live: segmentLive,
            startedAt: segmentLive ? liveStartedAt : timing.startedAt,
            durationMs,
            expanded,
            stopped,
            streaming,
          },
        });
      });

    // If the turn is still live but its tail is a message/report (not a live ActivityBlock or active compaction
    // notice), show a trailing shimmering Waiting row so the user sees the agent is still working or waiting.
    if (live && lastNonBoundarySeg !== -1) {
      const tail = out[out.length - 1];
      const tailIsLiveActivity = tail?.kind === "activity" && tail.block.live;
      const tailIsActiveNotice =
        tail?.kind === "row" &&
        tail.row.kind === "notice" &&
        (tail.row.event?.kind === "Compaction" || tail.row.event?.kind === "Handoff") &&
        tail.row.event.active;
      if (!tailIsLiveActivity && !tailIsActiveNotice) {
        const label = tail?.kind === "row" && tail.row.kind === "report" ? "Waiting on subagent…" : "Waiting…";
        out.push({
          kind: "waiting",
          key: `waiting-${start}`,
          startedAt: liveStartedAt,
          label,
        });
      }
    }
  });

  return out;
}
