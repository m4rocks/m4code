import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { ToolCall } from "@/protocol/ToolCall";
import type { TurnSpan } from "@/protocol/TurnSpan";

import { stripSuggestionsFences } from "../markdown/suggestions.logic";
import { classifyNotice, noticeStep, parseSubagentNotice, type NoticeStepInfo } from "./notice.logic";
import { isProgressNote } from "./reply.logic";
import { isHiddenPrompt, typedPart } from "./report.logic";
import { cardCall, type CardRef } from "./subagentNotice.logic";
import { isHarnessStartCall, type TimelineRow } from "./timeline.logic";

/**
 * A conversation as the rows of its timeline, in the order things happened.
 *
 * While a turn runs, rows are only added at the end or updated where they are: every message of the agent is a row, the
 * tools and thoughts between two rows are one closed work line, and each start or new message of a subagent is a card.
 * Work since the last row is the status's to show; it becomes its line when the next row arrives or the run ends.
 * When the run ends it settles, once: its short progress notes (`isProgressNote`) go into the work line beside them and
 * the work lines that then touch become one. A run's look depends only on its own entries, so it never changes again,
 * and a reload draws the same rows. What is going on right now is not a row: `timelineStatus` (status.logic.ts).
 */

export type ActivityStep =
  | { kind: "tool"; key: string; index: number; call: ToolCall }
  | { kind: "thought"; key: string; index: number; text: string }
  | { kind: "commentary"; key: string; index: number; text: string }
  | { kind: "notice"; key: string; index: number; text: string; notice: NoticeStepInfo };

export interface ActivityBlockData {
  key: string;
  /** Expand key in `ExpandState` (`fold:<entry>`). */
  foldKey: string;
  steps: ActivityStep[];
  /** Work of the running turn since its last row: the status shows it, and it is no row yet. */
  live: boolean;
  /** How long the run took, on its last work line; null elsewhere, and for runs the host never timed. */
  durationMs: number | null;
  expanded: boolean;
  /** How the run ended when it did not finish: the user stopped it, a usage limit did, or an error. */
  ended: "stopped" | "limited" | "failed" | null;
  /** The last step is a thought being written. */
  streaming: boolean;
}

export type SubagentNoticeRow = Extract<TimelineRow, { kind: "notice" }> & {
  /** The entry where the same subagent was resumed: this card's run was over by then. */
  until?: number;
};

export interface SubagentGroupData {
  notices: SubagentNoticeRow[];
}

export type FoldedItem =
  /** `bare`: a message with no buttons under it, one still being written or a note on the way. */
  | { kind: "row"; key: string; row: TimelineRow; streaming?: boolean; bare?: boolean }
  | { kind: "activity"; key: string; block: ActivityBlockData }
  | { kind: "subagents"; key: string; group: SubagentGroupData };

export interface FoldInput {
  timestamps?: ReadonlyArray<number | null>;
  origins?: ReadonlyArray<EntryOrigin | null>;
  spans?: ReadonlyArray<TurnSpan>;
  /** The session's turn is running. */
  running?: boolean;
  /** The host's start for the running turn. */
  turnStartedAt?: number | null;
  /** How the session's last turn ended, when it did not finish. */
  ended?: "failed" | "limited" | null;
  /** The key a user message's row goes by, when its bubble was on screen before the host had it. */
  userKeys?: (index: number) => string | undefined;
  isOpen?: (key: string) => boolean;
  /** Show every work line open (find in session is looking through them). */
  unfoldAll?: boolean;
}

/** One entry's share of the timeline, before neighbours are joined; `run` is the entry its run started at. */
type Part = { run: number; index: number } & (
  | { kind: "row"; row: TimelineRow }
  | { kind: "step"; step: ActivityStep }
  | { kind: "card"; row: SubagentNoticeRow }
);

const QUESTION_TOOL_RE = /ask_user|askuserquestion|ask_question/i;

/** The first entry of the run still going, or past the end when none is. */
export function liveFrom(entries: ReadonlyArray<Entry>, input: FoldInput): number {
  if (!input.running) return Number.POSITIVE_INFINITY;
  const spans = input.spans ?? [];
  const last = spans.at(-1);
  if (last !== undefined && last.endedAt === null) return last.entryIndex;
  // A session still starting, its message queued, has not reopened the run before it.
  if (spans.length > 0 && (input.turnStartedAt ?? null) === null) return Number.POSITIVE_INFINITY;
  for (let at = entries.length - 1; at >= 0; at -= 1) if ("User" in entries[at]!) return at;
  return 0;
}

/** Each entry as what it draws. Runs start where the host says one did, and before that at each message. */
function partsOf(entries: ReadonlyArray<Entry>, input: FoldInput): Part[] {
  const { timestamps = [], origins = [] } = input;
  const scouted = scoutCalls(entries);
  const starts = new Set((input.spans ?? []).map((span) => span.entryIndex));
  const timed = Math.min(Number.POSITIVE_INFINITY, ...starts);
  const parts: Part[] = [];
  let run = 0;
  let seenUsers = 0;
  entries.forEach((entry, index) => {
    if (starts.has(index) || (index < timed && "User" in entry && origins[index]?.kind !== "steer")) run = index;
    const at = { run, index };
    const timestamp = timestamps[index] ?? null;
    if ("Tool" in entry) {
      const call = entry.Tool;
      // A subagent's card stands for the call that started or messaged it.
      if (cardCall(call) === null && !scouted.has(index)) parts.push({ ...at, kind: "step", step: { kind: "tool", key: `tool-${call.id}`, index, call } });
    } else if ("Thought" in entry) {
      parts.push({ ...at, kind: "step", step: { kind: "thought", key: `thought-${index}`, index, text: entry.Thought } });
    } else if ("User" in entry) {
      const ordinal = seenUsers;
      seenUsers += 1;
      // Hidden system and subagent prompts are not the user's words.
      if (isHiddenPrompt(entry.User)) return;
      const text = typedPart(entry.User) ?? entry.User;
      const key = input.userKeys?.(index) ?? `user-${index}`;
      parts.push({ ...at, kind: "row", row: { kind: "user", key, index, text, ordinal, timestamp, origin: origins[index] ?? null } });
    } else if ("Agent" in entry) {
      if (stripSuggestionsFences(entry.Agent).trim() === "") return;
      parts.push({ ...at, kind: "row", row: { kind: "agent", key: `agent-${index}`, index, text: entry.Agent, timestamp } });
    } else if ("Notice" in entry) {
      const { text, error } = entry.Notice;
      const event = entry.Notice.event ?? null;
      // Usage-limit errors live in the status strip above the composer, not as a second card here.
      if (error && classifyNotice({ text, error, event }).kind === "limit") return;
      const action = error ? undefined : parseSubagentNotice(text)?.action;
      // A report coming back is told by the card of the run it ends.
      if (action === "reported" || action === "limited") return;
      const row = { kind: "notice" as const, key: `notice-${index}`, index, text, error, event, threadId: entry.Notice.threadId ?? null, timestamp };
      const small = noticeStep(row);
      if (action !== undefined) parts.push({ ...at, kind: "card", row });
      else if (small !== null) parts.push({ ...at, kind: "step", step: { kind: "notice", key: row.key, index, text, notice: small } });
      else parts.push({ ...at, kind: "row", row });
    }
  });
  return withCardsFromCalls(parts, entries, timestamps);
}

/** The calls a scout's card stands for. */
function scoutCalls(entries: ReadonlyArray<Entry>): Set<number> {
  const calls = new Set<number>();
  let asked: number | null = null;
  entries.forEach((entry, index) => {
    if ("Tool" in entry && /scout_context/i.test(entry.Tool.title) && entry.Tool.status !== "Failed") asked = index;
    else if ("User" in entry) asked = null;
    else if (asked !== null && "Notice" in entry && parseSubagentNotice(entry.Notice.text)?.action === "scouted") {
      calls.add(asked);
      asked = null;
    }
  });
  return calls;
}

/** A card for every call that started or messaged a subagent and left no notice: sessions saved before the host wrote
 * one for a new message, and older hosts, which also dropped the second of two identical spawn notices. */
function withCardsFromCalls(parts: Part[], entries: ReadonlyArray<Entry>, timestamps: ReadonlyArray<number | null>): Part[] {
  const cards = parts.filter((part) => part.kind === "card");
  const calls: Array<{ index: number; ref: CardRef }> = [];
  entries.forEach((entry, index) => {
    const ref = "Tool" in entry ? cardCall(entry.Tool)?.ref : null;
    if (ref) calls.push({ index, ref });
  });
  if (calls.length === 0) return parts;

  const spawn = (action: string | undefined) => action === "spawned";
  const claimed = new Set<Part>();
  const missing = calls.filter(({ ref }) => {
    const own = cards.find((card) => !claimed.has(card) && card.row.threadId === ref.id &&
      spawn(parseSubagentNotice(card.row.text)?.action) === spawn(ref.action));
    if (own !== undefined) claimed.add(own);
    return own === undefined;
  });
  const extra: Part[] = [];
  /** Where each run's last notice without an id is: a spawn added after it stands after it. */
  const taken = new Map<number, number>();
  for (const { index, ref } of missing) {
    let run = 0;
    for (const part of parts) if (part.index <= index) run = part.run;
    // A spawn notice without a child id is this call's, when it is in the same run.
    const unbound = spawn(ref.action)
      ? cards.find((card) => !claimed.has(card) && !card.row.threadId && card.run === run && spawn(parseSubagentNotice(card.row.text)?.action))
      : undefined;
    if (unbound !== undefined) {
      claimed.add(unbound);
      unbound.row.threadId = ref.id;
      taken.set(run, unbound.index);
      continue;
    }
    const verb = ref.action === "spawned" ? "Spawned" : ref.action === "resumed" ? "Resumed" : "Messaged";
    const text = `${verb} subagent New session (${ref.harnessName ?? "agent"}).`;
    const row = { kind: "notice" as const, key: `notice-call-${index}`, index, text, error: false, event: null, threadId: ref.id, timestamp: timestamps[index] ?? null };
    extra.push({ run, index: spawn(ref.action) ? Math.max(index, taken.get(run) ?? index) : index, kind: "card", row });
  }
  return extra.length === 0 ? parts : [...parts, ...extra].sort((a, b) => a.index - b.index);
}

/** Where each card's run was over: the next time the same subagent was resumed. */
function endEarlierRuns(parts: Part[]): void {
  const resumed = new Map<string, number>();
  for (let at = parts.length - 1; at >= 0; at -= 1) {
    const part = parts[at]!;
    if (part.kind !== "card" || !part.row.threadId) continue;
    const until = resumed.get(part.row.threadId);
    if (until !== undefined) part.row.until = until;
    if (parseSubagentNotice(part.row.text)?.action === "resumed") resumed.set(part.row.threadId, part.index);
  }
}

/**
 * Turns a finished run's progress notes into steps of the work beside them. A message stays when it is the last before
 * the user's next words or the run's end, comes before a question, holds more than a note, or has no work to go into.
 */
function settle(parts: Part[], from: number): void {
  const isWork = (part: Part) => part.kind === "step" && (part.step.kind === "tool" || part.step.kind === "thought");
  const note = parts.map((part, at) => {
    if (part.index >= from || part.kind !== "row" || part.row.kind !== "agent") return false;
    if (!isProgressNote(stripSuggestionsFences(part.row.text).trim())) return false;
    for (let next = at + 1; next < parts.length && parts[next]!.run === part.run; next += 1) {
      const later = parts[next]!;
      if (later.kind === "step" && later.step.kind === "tool" && QUESTION_TOOL_RE.test(later.step.call.title)) return false;
      if (later.kind === "row" && later.row.kind === "user") return false;
      if (later.kind === "row" && later.row.kind === "agent") return true;
    }
    return false;
  });
  const besideWork = (at: number, step: 1 | -1) => {
    let next = at + step;
    while (note[next] === true) next += step;
    return parts[next]?.run === parts[at]!.run && isWork(parts[next]!);
  };
  const into = note.map((is, at) => is && (besideWork(at, -1) || besideWork(at, 1)));
  into.forEach((is, at) => {
    const part = parts[at]!;
    if (!is || part.kind !== "row" || part.row.kind !== "agent") return;
    const { key, index, text } = part.row;
    parts[at] = { run: part.run, index, kind: "step", step: { kind: "commentary", key, index, text } };
  });
}

export function timelineItems(entries: ReadonlyArray<Entry>, input: FoldInput = {}): FoldedItem[] {
  const from = liveFrom(entries, input);
  const parts = partsOf(entries, input);
  endEarlierRuns(parts);
  settle(parts, from);

  /** The last message of each run, which keeps its buttons however short it is. */
  const lastSaid = new Map<number, number>();
  for (const part of parts) if (part.kind === "row" && part.row.kind === "agent") lastSaid.set(part.run, part.index);
  const answers = new Set(lastSaid.values());

  const out: FoldedItem[] = [];
  /** The last work line of each run, by the run. */
  const lines = new Map<number, ActivityBlockData>();
  let open: { run: number; steps: ActivityStep[] } | null = null;
  let group: { run: number; action: string; notices: SubagentNoticeRow[] } | null = null;

  const close = (live: boolean) => {
    if (open === null) return;
    const { run, steps } = open;
    open = null;
    // The host's record that the agent started is not worth a line of its own.
    if (!live && steps.every((step) => step.kind === "tool" && isHarnessStartCall(step.call))) return;
    const first = (steps.find((step) => step.kind !== "commentary") ?? steps[0]!).index;
    const opened = steps.find((step) => input.isOpen?.(`fold:${step.index}`))?.index;
    const last = steps.at(-1)!;
    const block: ActivityBlockData = {
      key: `work-${first}`,
      foldKey: `fold:${opened ?? first}`,
      steps,
      // Find in session looks through the work, so there it is a line like any other.
      live: live && input.unfoldAll !== true,
      durationMs: null,
      expanded: input.unfoldAll === true || opened !== undefined,
      ended: null,
      streaming: live && last.kind === "thought" && last.index === entries.length - 1,
    };
    lines.set(run, block);
    out.push({ kind: "activity", key: block.key, block });
  };

  for (const part of parts) {
    if (open !== null && open.run !== part.run) close(false);
    if (part.kind === "step") {
      group = null;
      open ??= { run: part.run, steps: [] };
      open.steps.push(part.step);
      continue;
    }
    close(false);
    if (part.kind === "card") {
      const action: string = parseSubagentNotice(part.row.text)!.action;
      if (group !== null && group.run === part.run && group.action === action) {
        group.notices.push(part.row);
        continue;
      }
      group = { run: part.run, action, notices: [part.row] };
      out.push({ kind: "subagents", key: `subagents-${part.row.key}`, group });
      continue;
    }
    group = null;
    const { row } = part;
    const streaming = row.kind === "agent" && row.index >= from && row.index === entries.length - 1;
    const bare = row.kind === "agent" && (streaming || (isProgressNote(stripSuggestionsFences(row.text).trim()) && !(row.index < from && answers.has(row.index))));
    out.push({ kind: "row", key: row.key, row, streaming, bare });
  }
  close(from <= entries.length - 1);

  for (const span of input.spans ?? []) {
    const block = span.entryIndex < from && span.endedAt !== null ? lines.get(span.entryIndex) : undefined;
    if (block !== undefined) block.durationMs = (block.durationMs ?? 0) + Math.max(0, span.endedAt! - span.startedAt);
  }
  for (const part of parts) {
    if (part.kind !== "row" || part.row.kind !== "notice" || part.row.error || part.row.text.trim() !== "Stopped.") continue;
    const block = part.run < from ? lines.get(part.run) : undefined;
    if (block !== undefined) block.ended = "stopped";
  }
  // The host keeps this on the session, not in the conversation, so only the last run can be known to have failed.
  const lastRun = parts.at(-1)?.run;
  const failed = lastRun === undefined || lastRun >= from ? undefined : lines.get(lastRun);
  if (failed !== undefined && input.ended) failed.ended = input.ended;
  return out;
}
