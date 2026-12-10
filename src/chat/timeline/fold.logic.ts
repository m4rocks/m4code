import type { TurnSpan } from "@/protocol/TurnSpan";

import type { TimelineRow } from "./timeline.logic";

/**
 * Turns, folded the way t3code folds them. Every message of the user's opens a turn, and the turn gets a header row
 * right under the message: "Working for 12s" while the agent works, with everything it does shown below, then
 * "Worked for 1m 3s" once it is done, folded so only the agent's last words stay in view. The header's chevron (or
 * Ctrl+O) opens the turn again.
 *
 * What a fold never hides: notices (an error, a stop, a compaction) and a subagent's report. A turn that was
 * stopped or failed is not folded at all, since what it did before it ended is what explains it. A finished turn with
 * nothing to fold (an answer alone) still gets its header, without a chevron, so it says how long it took, unless it
 * is older than the record of its runs and has no time to say.
 */

export interface TurnHeader {
  key: string;
  /** The expand key for the fold (`foldKey`). */
  foldKey: string;
  /** The turn is still running: the header counts up and nothing is folded. */
  working: boolean;
  /** When the turn started, for the live count; null when the host never said. */
  startedAt: number | null;
  /** What the finished turn took; null when its runs predate the record of them. */
  durationMs: number | null;
  /** The fold is open: everything the turn did is shown. */
  expanded: boolean;
  /** The turn has something to fold, so the header opens and closes it. */
  collapsible: boolean;
  /** The user stopped the turn. */
  stopped: boolean;
}

export type FoldedItem =
  | { kind: "row"; key: string; row: TimelineRow }
  | { kind: "turn"; key: string; header: TurnHeader };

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
  /** Whether a turn's fold is open. */
  isOpen: (key: string) => boolean;
  /** Show every turn whole (find in session is looking through them). */
  unfoldAll?: boolean;
}

function wasStopped(rows: TimelineRow[]): boolean {
  return rows.some((row) => row.kind === "notice" && !row.error && row.text.trim() === "Stopped.");
}

/** A turn ended early: the agent was stopped, or failed. */
function endedEarly(rows: TimelineRow[]): boolean {
  return wasStopped(rows) || rows.some((row) => row.kind === "notice" && row.error);
}

/** Steps that failed stay in view after the answer: they are what a reader would look for. */
function failedWork(row: TimelineRow): boolean {
  return row.kind === "work" && (row.failed || row.live);
}

/** The rows a closed fold hides: everything before the agent's last words except notices and reports, and the
 *  settled steps after them. */
export function hiddenRows(rows: TimelineRow[]): Set<string> {
  let terminal = -1;
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at]!;
    if (row.kind === "agent" && row.text.trim().length > 0) {
      terminal = at;
      break;
    }
  }
  const hidden = new Set<string>();
  rows.forEach((row, at) => {
    if (at === terminal) return;
    if (row.kind === "notice" || row.kind === "report" || row.kind === "user") return;
    if (terminal !== -1 && at > terminal && (row.kind !== "work" || failedWork(row))) return;
    hidden.add(row.key);
  });
  // Only a boundary (which draws nothing) is not worth a header.
  const worth = rows.some((row) => hidden.has(row.key) && row.kind !== "boundary");
  return worth ? hidden : new Set();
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
    const pushRows = (list: TimelineRow[]) => {
      for (const row of list) out.push({ kind: "row", key: row.key, row });
    };
    if (opener !== null) pushRows([opener]);

    const key = foldKey(start);
    if (live) {
      // A live turn counts up from when the host started it, or else from its open run; never from one that ended.
      out.push({
        kind: "turn",
        key: `turn-${start}`,
        header: {
          key: `turn-${start}`,
          foldKey: key,
          working: true,
          startedAt: input.turnStartedAt ?? (open ? timing.startedAt : null),
          durationMs: null,
          expanded: true,
          collapsible: false,
          stopped: false,
        },
      });
      pushRows(body);
      return;
    }

    // The words before a steer belong to a run that is still going: nothing of it folds until the run is over.
    if (body.length === 0 || open) {
      pushRows(body);
      return;
    }
    const hidden = endedEarly(body) ? new Set<string>() : hiddenRows(body);
    const collapsible = hidden.size > 0;
    // A turn from before runs were placed has no time to say, and with nothing to fold no header is worth drawing.
    if (!collapsible && timing.durationMs === null) {
      pushRows(body);
      return;
    }
    const expanded = !collapsible || input.unfoldAll === true || input.isOpen(key);
    out.push({
      kind: "turn",
      key: `turn-${start}`,
      header: {
        key: `turn-${start}`,
        foldKey: key,
        working: false,
        startedAt: timing.startedAt,
        durationMs: timing.durationMs,
        expanded,
        collapsible,
        stopped: wasStopped(body),
      },
    });
    pushRows(expanded ? body : body.filter((row) => !hidden.has(row.key)));
  });
  return out;
}
