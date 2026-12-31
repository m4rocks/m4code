import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { ToolCall } from "@/protocol/ToolCall";
import type { TurnSpan } from "@/protocol/TurnSpan";

import { stripSuggestionsFences } from "../markdown/suggestions.logic";
import { classifyNotice, noticeStep, parseSubagentNotice, type NoticeStepInfo, type ParsedSubagentNotice } from "./notice.logic";
import { isPassingUpdate, isProgressNote, isSubstantial } from "./reply.logic";
import { isHiddenPrompt, typedPart } from "./report.logic";
import { cardCall, type CardRef } from "./subagentNotice.logic";
import { isHarnessStartCall, type TimelineRow } from "./timeline.logic";

/**
 * A conversation as the rows of its timeline, in the order things happened.
 *
 * While a turn runs, rows are added at the end or updated where they are: the agent's newest message is always a row, the
 * tools and thoughts between two rows are one closed work line, and each start or new message of a subagent is a card.
 * Work since the last row is the status's to show; it becomes its line when the next row arrives or the run ends.
 * A short progress note (`isProgressNote`) goes into the work line beside it once the next message is there, and the
 * work lines that then touch become one, so a talkative agent does not fill the view. A longer update
 * (`isPassingUpdate`) follows once a later message has substance too. Subagents started with only thoughts and notes
 * between them share a card. A run's look depends only on its own entries, not on whether it still goes, so it never changes
 * again, and a reload draws the same rows. What is going on right now is not a row: `timelineStatus` (status.logic.ts).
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
  /** How the run ended when a usage limit or an error ended it. One the user stopped has a notice that says so. */
  ended: "limited" | "failed" | null;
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

const QUESTION_TOOL_RE = /ask_user|askuserquestion|ask_question|run_as_admin|run_with_secret/i;

/**
 * What one entry draws as, parsed once. Entries are immutable — the store replaces an entry rather than editing it —
 * so a streaming frame reuses every previous entry's facts instead of re-running the classifiers over the whole
 * conversation. Nothing here reads the fold's changing inputs (spans, timestamps, origins, what is open): only the
 * entry itself, so a cached fact can never go stale.
 */
interface EntryFacts {
  /** A hidden system or subagent prompt, not the user's words. */
  hidden: boolean;
  /** The user's words with any hand-off transcript cut away. */
  typed: string | null;
  /** An agent message's words without suggestion fences, trimmed: what the note classifiers read. */
  agent: string;
  /** A short progress note, which folds into the work beside it once the next message is there. */
  progress: boolean;
  /** A usage-limit error notice, which lives in the status strip rather than the conversation. */
  limit: boolean;
  /** The subagent action a notice names, whatever its error flag. */
  parsed: ParsedSubagentNotice | null;
  /** The step a small notice becomes. */
  small: NoticeStepInfo | null;
  /** The subagent a tool call started or messaged, when the call's answer says. */
  card: { ref: CardRef | null } | null;
  /** A scout context call, whose card the scout's notice stands for. */
  scout: boolean;
  /** An ask-user call, which keeps the work line open for the answer. */
  question: boolean;
}

const factsCache = new WeakMap<Entry, EntryFacts>();

function factsOf(entry: Entry): EntryFacts {
  const cached = factsCache.get(entry);
  if (cached !== undefined) return cached;
  const facts: EntryFacts = {
    hidden: false, typed: null, agent: "", progress: false, limit: false,
    parsed: null, small: null, card: null, scout: false, question: false,
  };
  if ("User" in entry) {
    facts.hidden = isHiddenPrompt(entry.User);
    facts.typed = typedPart(entry.User);
  } else if ("Agent" in entry) {
    facts.agent = stripSuggestionsFences(entry.Agent).trim();
    facts.progress = isProgressNote(facts.agent);
  } else if ("Notice" in entry) {
    const { text, error } = entry.Notice;
    const event = entry.Notice.event ?? null;
    facts.limit = error && classifyNotice({ text, error, event }).kind === "limit";
    facts.parsed = parseSubagentNotice(text);
    facts.small = noticeStep({ text, error, event });
  } else if ("Tool" in entry) {
    facts.card = cardCall(entry.Tool);
    facts.scout = /scout_context/i.test(entry.Tool.title) && entry.Tool.status !== "Failed";
    facts.question = QUESTION_TOOL_RE.test(entry.Tool.title);
  }
  factsCache.set(entry, facts);
  return facts;
}

/** Whether the span at the entry continues the step before it instead of starting a new run. */
function continuesRun(entry: Entry | undefined, last: Part | undefined): boolean {
  const visibleUser = entry !== undefined && "User" in entry && !factsOf(entry).hidden;
  return !visibleUser && last?.kind === "step";
}

/** The run still going, from the spans' effective runs. */
function liveRun(entries: ReadonlyArray<Entry>, input: FoldInput, spanRuns: ReadonlyMap<number, number>): number {
  if (!input.running) return Number.POSITIVE_INFINITY;
  const spans = input.spans ?? [];
  const last = spans.at(-1);
  if (last !== undefined && last.endedAt === null) return spanRuns.get(last.entryIndex) ?? last.entryIndex;
  // A session still starting, its message queued, has not reopened the run before it.
  if (spans.length > 0 && (input.turnStartedAt ?? null) === null) return Number.POSITIVE_INFINITY;
  for (let at = entries.length - 1; at >= 0; at -= 1) if ("User" in entries[at]!) return at;
  return 0;
}

/** The first entry of the run still going, or past the end when none is. */
export function liveFrom(entries: ReadonlyArray<Entry>, input: FoldInput): number {
  if (!input.running) return Number.POSITIVE_INFINITY;
  const spans = input.spans ?? [];
  const last = spans.at(-1);
  const spanRuns = last !== undefined && last.endedAt === null ? partsOf(entries, input).spanRuns : new Map<number, number>();
  return liveRun(entries, input, spanRuns);
}

/** Each entry as what it draws. Runs start where the host says one did, and before that at each message. */
function partsOf(entries: ReadonlyArray<Entry>, input: FoldInput): { parts: Part[]; spanRuns: Map<number, number> } {
  const { timestamps = [], origins = [] } = input;
  const scouted = scoutCalls(entries);
  const spans = input.spans ?? [];
  const starts = new Set(spans.map((span) => span.entryIndex));
  const timed = Math.min(Number.POSITIVE_INFINITY, ...starts);
  const parts: Part[] = [];
  const spanRuns = new Map<number, number>();
  let run = 0;
  let seenUsers = 0;
  entries.forEach((entry, index) => {
    if (starts.has(index)) {
      // A hidden or entry-less restart continues the work it interrupted; a visible user message or a row ends it.
      if (!continuesRun(entry, parts.at(-1))) run = index;
      spanRuns.set(index, run);
    } else if (index < timed && "User" in entry && origins[index]?.kind !== "steer") run = index;
    const at = { run, index };
    const timestamp = timestamps[index] ?? null;
    const facts = factsOf(entry);
    if ("Tool" in entry) {
      const call = entry.Tool;
      // A subagent's card stands for the call that started or messaged it.
      if (facts.card === null && !scouted.has(index)) parts.push({ ...at, kind: "step", step: { kind: "tool", key: `tool-${call.id}`, index, call } });
    } else if ("Thought" in entry) {
      parts.push({ ...at, kind: "step", step: { kind: "thought", key: `thought-${index}`, index, text: entry.Thought } });
    } else if ("User" in entry) {
      const ordinal = seenUsers;
      seenUsers += 1;
      // Hidden system and subagent prompts are not the user's words.
      if (facts.hidden) return;
      const text = facts.typed ?? entry.User;
      const key = input.userKeys?.(index) ?? `user-${index}`;
      parts.push({ ...at, kind: "row", row: { kind: "user", key, index, text, ordinal, timestamp, origin: origins[index] ?? null } });
    } else if ("Agent" in entry) {
      if (facts.agent === "") return;
      parts.push({ ...at, kind: "row", row: { kind: "agent", key: `agent-${index}`, index, text: entry.Agent, timestamp } });
    } else if ("Notice" in entry) {
      const { text, error } = entry.Notice;
      const event = entry.Notice.event ?? null;
      // Usage-limit errors live in the status strip above the composer, not as a second card here.
      if (facts.limit) return;
      const action = error ? undefined : facts.parsed?.action;
      // A report coming back is told by the card of the run it ends.
      if (action === "reported" || action === "limited") return;
      const row = { kind: "notice" as const, key: `notice-${index}`, index, text, error, event, threadId: entry.Notice.threadId ?? null, timestamp };
      const small = facts.small;
      if (action !== undefined) parts.push({ ...at, kind: "card", row });
      else if (small !== null) parts.push({ ...at, kind: "step", step: { kind: "notice", key: row.key, index, text, notice: small } });
      else parts.push({ ...at, kind: "row", row });
    }
  });
  for (const span of spans) {
    if (spanRuns.has(span.entryIndex)) continue;
    // A span past the last entry so far (the live one) takes the run before it only when it continues a step.
    spanRuns.set(span.entryIndex, continuesRun(undefined, parts.at(-1)) ? run : span.entryIndex);
  }
  return { parts: withCardsFromCalls(parts, entries, timestamps), spanRuns };
}

/** The calls a scout's card stands for. */
function scoutCalls(entries: ReadonlyArray<Entry>): Set<number> {
  const calls = new Set<number>();
  let asked: number | null = null;
  entries.forEach((entry, index) => {
    const facts = factsOf(entry);
    if ("Tool" in entry && facts.scout) asked = index;
    else if ("User" in entry) asked = null;
    else if (asked !== null && "Notice" in entry && facts.parsed?.action === "scouted") {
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
    const ref = "Tool" in entry ? factsOf(entry).card?.ref : null;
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
 * Turns an agent's words on the way into steps of the work beside them. A message stays when it is the last before the
 * user's next words, a question or the run's end, holds more than a note, or has no work to go into. A short note folds
 * once the next message is there, and a longer update once a later one has substance too, so the latest of those stays.
 * Later messages only add to that, so nothing that folded comes back.
 */
function settle(parts: Part[], entries: ReadonlyArray<Entry>, isOpen: FoldInput["isOpen"]): void {
  const isWork = (part: Part) => part.kind === "step" && (part.step.kind === "tool" || part.step.kind === "thought");
  const note = parts.map(() => false);
  let run: number | null = null;
  /** The message that closes the stretch being read, from its end, was seen. */
  let closed = false;
  /** A later message of the stretch has substance. */
  let replaced = false;
  /** Work was done between this message and the next. */
  let worked = false;
  for (let at = parts.length - 1; at >= 0; at -= 1) {
    const part = parts[at]!;
    if (part.run !== run) {
      run = part.run;
      closed = false;
    }
    if (part.kind === "step") {
      // A part's index is the entry it was built from, so the entry's own facts answer for it.
      if (part.step.kind === "tool" && factsOf(entries[part.step.index]!).question) closed = false;
      if (isWork(part)) worked = true;
    } else if (part.kind === "row" && part.row.kind === "user") {
      closed = false;
    } else if (part.kind === "row" && part.row.kind === "agent") {
      const facts = factsOf(entries[part.index]!);
      note[at] = closed && (facts.progress || (worked && isPassingUpdate(facts.agent, replaced)));
      replaced = (closed && replaced) || isSubstantial(facts.agent);
      closed = true;
      worked = false;
    }
  }
  for (let at = 0; at < parts.length; at += 1) {
    if (note[at] !== true) continue;
    const start = at;
    while (note[at + 1] === true) at += 1;
    // A run's last message is no note, so the notes together here are of one run.
    const beside = [parts[start - 1], parts[at + 1]].map((part) => (part?.run === parts[start]!.run ? part : undefined));
    const [before, after] = beside;
    if (!beside.some((part) => part !== undefined && isWork(part))) continue;
    // A line the reader opened is not joined to the one above it, which would move it under them: the note right above
    // it stays, between the two.
    const apart = before?.kind === "step" && after?.kind === "step" && isOpen?.(`fold:${after.step.index}`) === true;
    for (let into = start; into <= (apart ? at - 1 : at); into += 1) {
      const part = parts[into]!;
      if (part.kind !== "row" || part.row.kind !== "agent") continue;
      const { key, index, text } = part.row;
      parts[into] = { run: part.run, index, kind: "step", step: { kind: "commentary", key, index, text } };
    }
  }
}

/**
 * Drops a "messaged" card that repeats an earlier card for the same subagent in the same run, with only thoughts,
 * commentary or other subagent cards between them. Tool work, a user message or an agent message in between keeps
 * the cards apart.
 */
function dropRepeatedMessages(parts: Part[]): void {
  for (let at = parts.length - 1; at >= 0; at -= 1) {
    const card = parts[at]!;
    if (card.kind !== "card" || card.row.threadId === null) continue;
    if (parseSubagentNotice(card.row.text)?.action !== "messaged") continue;
    let repeated = false;
    for (let before = at - 1; before >= 0; before -= 1) {
      const part = parts[before]!;
      if (part.run !== card.run) break;
      if (part.kind === "card") {
        if (part.row.threadId === card.row.threadId) {
          repeated = true;
          break;
        }
        continue;
      }
      if (part.kind === "step" && (part.step.kind === "thought" || part.step.kind === "commentary")) continue;
      break;
    }
    if (repeated) parts.splice(at, 1);
  }
}

/**
 * Puts a card beside the one before it when the agent only thought or left a note between the two, so they become one
 * group; those steps go into the work line after them. A line the reader opened stays where it is.
 */
function joinCards(parts: Part[], isOpen: FoldInput["isOpen"]): void {
  const action = (part: Part) => (part.kind === "card" ? parseSubagentNotice(part.row.text)?.action : undefined);
  const opened = (part: Part | undefined) => part?.kind === "step" && isOpen?.(`fold:${part.step.index}`) === true;
  for (let at = 1; at < parts.length; at += 1) {
    const card = parts[at]!;
    if (card.kind !== "card") continue;
    let before = at - 1;
    while (before >= 0) {
      const part = parts[before]!;
      if (part.kind !== "step" || (part.step.kind !== "thought" && part.step.kind !== "commentary")) break;
      before -= 1;
    }
    const other = parts[before];
    if (before === at - 1 || other?.run !== card.run || action(other) !== action(card)) continue;
    if (parts.slice(before + 1, at).some(opened) || opened(parts[at + 1])) continue;
    parts.splice(at, 1);
    parts.splice(before + 1, 0, card);
  }
}

export function timelineItems(entries: ReadonlyArray<Entry>, input: FoldInput = {}): FoldedItem[] {
  const { parts, spanRuns } = partsOf(entries, input);
  const from = liveRun(entries, input, spanRuns);
  endEarlierRuns(parts);
  settle(parts, entries, input.isOpen);
  dropRepeatedMessages(parts);
  joinCards(parts, input.isOpen);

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
    const bare = row.kind === "agent" && (streaming || (factsOf(entries[row.index]!).progress && !(row.index < from && answers.has(row.index))));
    out.push({ kind: "row", key: row.key, row, streaming, bare });
  }
  close(from <= entries.length - 1);

  for (const span of input.spans ?? []) {
    const effectiveRun = spanRuns.get(span.entryIndex) ?? span.entryIndex;
    const block = effectiveRun < from && span.endedAt !== null ? lines.get(effectiveRun) : undefined;
    if (block !== undefined) block.durationMs = (block.durationMs ?? 0) + Math.max(0, span.endedAt! - span.startedAt);
  }
  // The host keeps this on the session, not in the conversation, so only the last run can be known to have failed.
  const lastRun = parts.at(-1)?.run;
  const failed = lastRun === undefined || lastRun >= from ? undefined : lines.get(lastRun);
  if (failed !== undefined && input.ended) failed.ended = input.ended;
  return out;
}
