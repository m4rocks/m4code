import type { ToolCall } from "@/protocol/ToolCall";
import type { TurnSpan } from "@/protocol/TurnSpan";

import { noticeStep, type NoticeStepInfo } from "./notice.logic";
import { retainedReplies } from "./reply.logic";
import { extractSpawnToolRef, isSubagentSpawnTool, parseSubagentNotice } from "./subagentNotice.logic";
import type { TimelineRow } from "./timeline.logic";

/**
 * Turns, each drawn the way a chat with an agent reads best: the user's message, one trace that holds everything the
 * agent did along the way (tools, thoughts and the words it wrote while working), and the last thing it said.
 *
 * Informational notices (compactions, handoffs, worktree moves, usage pacing, advisor nudges) are steps of the trace, in
 * the order they happened, so they no longer split a turn's work; `noticeStep` (notice.logic.ts) says which ones.
 *
 * What stays outside the trace, in the order it happened:
 * - Errors, stops, fresh-session links and subagent reports — each separates the trace so work before and after it
 *   stays on its own side of the notice. So does an informational notice after the turn's answer, or in a turn with no
 *   work, which has no trace to go in.
 * - The agent's latest message, while it works as well as once it is done. A newer message takes its place and the
 *   older one goes into the trace. After a steer the agent answered, nothing before the steer stays out unless
 *   `retainedReplies` keeps it.
 * - Earlier messages `retainedReplies` (reply.logic.ts) keeps: images, inline UI and tables, the words before a
 *   question, a long reply a steer cut off, and an answer followed by a short sign-off. They sit below the trace, in
 *   order, before the answer.
 */

export type ActivityStep =
  | { kind: "tool"; key: string; index: number; call: ToolCall }
  | { kind: "thought"; key: string; index: number; text: string }
  | { kind: "commentary"; key: string; index: number; text: string }
  | { kind: "notice"; key: string; index: number; text: string; notice: NoticeStepInfo };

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
  /** The user stopped the turn, or a usage limit did. */
  stopped: boolean;
  /** The turn ended in an error. */
  failed: boolean;
  /** The block's last step is a thought currently streaming. */
  streaming: boolean;
}

export type SubagentNoticeRow = Extract<TimelineRow, { kind: "notice" }>;

export interface SubagentGroupData {
  key: string;
  /** Expand key in `ExpandState` (`subagents:<firstNoticeIndex>`). */
  foldKey: string;
  notices: SubagentNoticeRow[];
}

export type FoldedItem =
  | { kind: "row"; key: string; row: TimelineRow; streaming?: boolean }
  | { kind: "activity"; key: string; block: ActivityBlockData }
  | { kind: "subagents"; key: string; group: SubagentGroupData };

export function foldKey(start: number): string {
  return `fold:${start}`;
}

export interface FoldInput {
  spans: ReadonlyArray<TurnSpan>;
  /** Entry timestamps, for a turn that began with a steer and has no run of its own. */
  timestamps?: ReadonlyArray<number | null>;
  /** The session's turn is running (the last turn is the live one). */
  running: boolean;
  /** How the session's last turn ended, when it did not finish: an error, or a usage limit that stopped it. */
  ended?: "failed" | "limited" | null;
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

  // A steer only splits the work once the agent produces something after it.
  const waiting: TimelineRow[] = [];
  while (input.running && turns.length > 0) {
    const tail = turns[turns.length - 1]!;
    const row = tail[0]!;
    if (tail.length !== 1 || row.kind !== "user" || row.origin?.kind !== "steer") break;
    // A deferred steer becomes a prompt of its own, even before its first chunk.
    if (input.spans.some((span) => span.entryIndex === row.index)) break;
    waiting.unshift({ ...row, pending: true });
    turns.pop();
  }

  const out: FoldedItem[] = [];
  let lastTrace: ActivityBlockData | undefined;
  turns.forEach((turn, at) => {
    const opener = turn[0]!.kind === "user" ? turn[0]! : null;
    const body = opener === null ? turn : turn.slice(1);
    const start = turn[0]!.index;
    if (opener?.origin?.kind !== "steer" || input.spans.some((span) => span.entryIndex === start)) {
      lastTrace = undefined;
    }
    const next = turns[at + 1];
    const end = next?.[0]?.index ?? waiting[0]?.index ?? Number.POSITIVE_INFINITY;
    const timing = turnTiming(start, end, input.spans, input.timestamps);
    // A run with no end is still going, whichever turn it sits in.
    const open = timing.startedAt !== null && timing.endedAt === null;
    // The last turn is the live one only once the host has started it: a session that is still starting, with the
    // message waiting in its queue, has not reopened the turn before it.
    const live = input.running && at === turns.length - 1 &&
      (open || input.turnStartedAt !== null);

    if (opener !== null) out.push({ kind: "row", key: opener.key, row: opener });

    // Words written before a steer are not the turn's answer when the agent wrote more after it.
    const steeredPast =
      next !== undefined && next[0]!.kind === "user" && next[0]!.origin?.kind === "steer" &&
      !input.spans.some((span) => span.entryIndex === end) && next.some(hasText);
    const answer = steeredPast ? -1 : terminalAgentIndex(body);
    const retained = retainedReplies(body, { steered: steeredPast, settled: !live });

    const segments: Array<{
      afterNotice: number | null;
      steps: ActivityStep[];
      outside: TimelineRow[];
      notice: TimelineRow | null;
    }> = [{ afterNotice: null, steps: [], outside: [], notice: null }];

    body.forEach((row, idx) => {
      const current = segments[segments.length - 1]!;
      // While the turn runs its latest message still moves into the trace, so a notice after it belongs there too.
      const info = row.kind === "notice" && (live || answer === -1 || idx < answer) ? noticeStep(row) : null;
      if (row.kind === "notice" && info !== null) {
        current.steps.push({ kind: "notice", key: row.key, index: row.index, text: row.text, notice: info });
      } else if (row.kind === "notice") {
        current.notice = row;
        segments.push({ afterNotice: row.index, steps: [], outside: [], notice: null });
      } else if (row.kind === "boundary" || row.kind === "user" || idx === answer || retained.has(idx)) {
        current.outside.push(row);
      } else if (row.kind === "agent") {
        if (hasText(row)) current.steps.push({ kind: "commentary", key: row.key, index: row.index, text: row.text });
      } else if (row.kind === "work") {
        for (const item of row.items) {
          current.steps.push(
            item.kind === "tool"
              ? { kind: "tool", key: `tool-${item.call.id}`, index: item.index, call: item.call }
              : { kind: "thought", key: `thought-${item.index}`, index: item.index, text: item.text },
          );
        }
      }
    });

    // Notices alone make no trace: a settled segment without work shows them as they are, in order with its other rows.
    segments.forEach((seg, segIdx) => {
      if ((live && segIdx === segments.length - 1) || !seg.steps.every((step) => step.kind === "notice")) return;
      const notices = new Set(seg.steps.map((step) => step.index));
      seg.outside = body.filter((row) => notices.has(row.index) || seg.outside.includes(row));
      seg.steps = [];
    });

    const activityIndices = segments.flatMap((seg, segIdx) =>
      (live && segIdx === segments.length - 1) || seg.steps.length > 0 ? [segIdx] : [],
    );
    const singleActivity = activityIndices.length === 1;

    segments.forEach((seg, segIdx) => {
      const segLive = live && segIdx === segments.length - 1;
      const parsedNotice =
        seg.notice !== null && seg.notice.kind === "notice" && !seg.notice.error
          ? parseSubagentNotice(seg.notice.text)
          : null;

      // Parallel subagent spawns often interleave `spawn_subagent` tool calls (or brief thoughts) with their
      // `Spawned subagent` notices. When no non-spawn tool call or agent commentary sits between two matching
      // subagent notices, fold them into one group so parallel spawns stay together.
      const prev = out[out.length - 1];
      const prevAction =
        prev?.kind === "subagents" ? parseSubagentNotice(prev.group.notices[0]!.text)?.action ?? null : null;
      const onlySpawnSteps =
        seg.outside.length === 0 &&
        seg.steps.every(
          (step) => step.kind === "thought" || (step.kind === "tool" && isSubagentSpawnTool(step.call)),
        );

      if (
        !segLive &&
        parsedNotice !== null &&
        seg.notice !== null &&
        seg.notice.kind === "notice" &&
        prev?.kind === "subagents" &&
        prevAction === parsedNotice.action &&
        onlySpawnSteps
      ) {
        if (seg.steps.length > 0) {
          const beforeGroup = out[out.length - 2];
          if (beforeGroup?.kind === "activity") {
            beforeGroup.block.steps.push(...seg.steps);
          } else {
            const key = `turn-${start}-${seg.afterNotice ?? segIdx}`;
            const fk = `${foldKey(start)}-${seg.afterNotice ?? segIdx}`;
            out.splice(out.length - 1, 0, {
              kind: "activity",
              key,
              block: {
                key,
                foldKey: fk,
                steps: [...seg.steps],
                live: false,
                startedAt: null,
                durationMs: null,
                expanded: input.unfoldAll === true || input.isOpen(fk),
                stopped: false,
                failed: false,
                streaming: false,
              },
            });
          }
        }
        prev.group.notices.push(seg.notice);
        return;
      }

      if (segLive || seg.steps.length > 0) {
        const key = seg.afterNotice === null ? `turn-${start}` : `turn-${start}-${seg.afterNotice}`;
        const fk = seg.afterNotice === null ? foldKey(start) : `${foldKey(start)}-${seg.afterNotice}`;
        const lastStep = seg.steps[seg.steps.length - 1];
        lastTrace = {
          key,
          foldKey: fk,
          steps: seg.steps,
          live: segLive,
          startedAt: segLive ? (input.turnStartedAt ?? (open ? timing.startedAt : null)) : singleActivity ? timing.startedAt : null,
          durationMs: segLive ? null : singleActivity ? timing.durationMs : null,
          expanded: input.unfoldAll === true || input.isOpen(fk),
          stopped: false,
          failed: false,
          streaming: segLive && lastStep?.kind === "thought" && body[body.length - 1]?.kind === "work",
        };
        out.push({ kind: "activity", key, block: lastTrace });
      }
      for (const row of seg.outside) {
        // Only the answer can still be streaming; a kept earlier message is finished.
        out.push({ kind: "row", key: row.key, row, streaming: live && row.kind === "agent" && row === body[answer] });
      }
      if (seg.notice !== null) {
        if (parsedNotice !== null && seg.notice.kind === "notice") {
          out.push({
            kind: "subagents",
            key: `subagents-${seg.notice.index}`,
            group: {
              key: `subagents-${seg.notice.index}`,
              foldKey: `subagents:${seg.notice.index}`,
              notices: [seg.notice],
            },
          });
        } else {
          out.push({ kind: "row", key: seg.notice.key, row: seg.notice });
        }
      }
    });
    // A stop after unanswered steers still belongs to the work above them.
    if (lastTrace && wasStopped(body)) lastTrace.stopped = true;
    // The host keeps this on the session, not in the conversation, so only the last turn can be known to have failed.
    if (lastTrace && !live && at === turns.length - 1) {
      if (input.ended === "failed") lastTrace.failed = true;
      else if (input.ended === "limited") lastTrace.stopped = true;
    }
  });

  // Legacy hosts deduplicated consecutive identical "Spawned subagent New session (...)" notices, leaving one notice
  // after two+ parallel spawn_subagent tool calls. Recover any missing spawned child ids from the adjacent tool calls.
  for (let i = 0; i < out.length; i += 1) {
    const item = out[i]!;
    if (item.kind !== "subagents") continue;
    const first = item.group.notices[0];
    if (first === undefined || parseSubagentNotice(first.text)?.action !== "spawned") continue;

    const prev = i > 0 ? out[i - 1] : undefined;
    if (prev?.kind !== "activity") continue;

    const refs = prev.block.steps.flatMap((step) => {
      if (step.kind !== "tool") return [];
      const ref = extractSpawnToolRef(step.call);
      return ref === null ? [] : [{ step, ref }];
    });
    if (refs.length <= item.group.notices.length) continue;

    const seenIds = new Set(
      item.group.notices.map((n) => n.threadId).filter((id): id is string => Boolean(id)),
    );
    const missing = refs.filter(({ ref }) => !seenIds.has(ref.id));
    if (missing.length === 0) continue;

    // Bind unclaimed notices first, then append synthetic notices for any remaining dropped spawns.
    let refAt = 0;
    const nextNotices: SubagentNoticeRow[] = item.group.notices.map((notice) => {
      if (notice.threadId || refAt >= missing.length) return notice;
      const bound = missing[refAt]!;
      refAt += 1;
      return { ...notice, threadId: bound.ref.id };
    });
    while (refAt < missing.length) {
      const extra = missing[refAt]!;
      refAt += 1;
      const harnessLabel = extra.ref.harnessName ?? parseSubagentNotice(first.text)?.harnessName ?? "Subagent";
      nextNotices.push({
        ...first,
        key: `notice-spawn-${extra.ref.id}`,
        text: `Spawned subagent New session (${harnessLabel}).`,
        threadId: extra.ref.id,
      });
    }
    item.group.notices = nextNotices;
  }

  for (const row of waiting) out.push({ kind: "row", key: row.key, row });
  return out;
}
