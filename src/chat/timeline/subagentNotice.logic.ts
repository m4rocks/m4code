import type { Entry } from "@/protocol/Entry";
import type { Harness } from "@/protocol/Harness";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ThreadDetails } from "@/runtime/store";
import { childThreads, subagentCurrentStep, subagentPhaseOfStatus, type SubagentPhase } from "@/subagent/subagent.logic";

import { plural, thoughtPreview } from "../markdown/markdown.logic";
import type { SubagentNoticeRow } from "./fold.logic";
import { parseSubagentNotice, type SubagentNoticeAction } from "./notice.logic";
import { m4codeToolName } from "./timeline.logic";

/**
 * Pure matching and summary helpers for subagent notices in the chat timeline.
 * Turns plain host notices (`Spawned subagent Foo (Codex).`, `Context scout (Codex).`)
 * into rich, live-linked rows that group consecutive spawns into one collapsible stack.
 */

export interface ResolvedSubagentNotice {
  key: string;
  action: SubagentNoticeAction;
  /** Child thread id when matched in the store (makes the row clickable to open the subagent pane). */
  threadId: string | null;
  harness: Harness;
  title: string;
  /** Live current step while working, report snippet when available, else model or terminal label. */
  subtitle: string;
  /** Model the child runs on, when known. */
  model: string | null;
  /** True for a Context Scout: a card like any subagent's, but there is no pane to open. */
  scout: boolean;
  /** True when a closed worker ended on its time limit rather than a manual stop. */
  timedOut: boolean;
  phase: SubagentPhase;
  /** Timestamp for the right-aligned clock label (notice time, or child's last activity / creation). */
  timestamp: number | null;
  startedAt: number | null;
  durationMs: number | null;
}

export interface SubagentGroupSummary {
  heading: string;
  breakdown: string;
  tone: SubagentPhase;
  /** Earliest start among running subagents, for the live ticking elapsed clock. */
  startedAt: number | null;
  /** Settled wall-clock span (earliest start to latest activity) once no subagent is running. */
  durationMs: number | null;
}

const HIDDEN_REPORT_RE = /^\[m4code notice\]\s+Subagent\s+(\S+)\s+\([^)]+\)\s+(?:reported back|ran out of usage and could not finish):\s*\n+([\s\S]+)$/i;
const STARTED_SUBAGENT_RE = /Started subagent\s+(\S+)\s+on\s+([^.\n]+)/i;

/** The subagent a call started or sent a message to, as its answer says it. */
export interface CardRef {
  action: "spawned" | "resumed" | "messaged";
  id: string;
  harnessName: string | null;
}

/** The host's own answers to the two calls (`host/agents/subagents.ts`). */
const CARD_ANSWERS: readonly [CardRef["action"], RegExp][] = [
  ["spawned", STARTED_SUBAGENT_RE],
  ["resumed", /\bSent to ([\w-]+)\. Its report\b/],
  ["messaged", /\bQueued for ([\w-]+): it takes it\b/],
  ["messaged", /\bsent guidance to ([\w-]+)\. Its report\b/],
];

/** Both current and legacy delegation tool names that a subagent card stands for. */
const CARD_TOOLS: ReadonlySet<string> = new Set([
  "delegate",
  "delegate_send",
  "spawn_subagent",
  "send_subagent_message",
]);

/**
 * A call a subagent card stands for, so it is no step of the work: one that started or messaged a subagent. Null for any
 * other call, a failed one among them. `ref` is null until the answer names the subagent.
 */
export function cardCall(call: ToolCall): { ref: CardRef | null } | null {
  const direct = m4codeToolName(call) ?? call.title.trim();
  if (!CARD_TOOLS.has(direct)) {
    return call.child_thread_id ? { ref: null } : null;
  }
  const { response, output, stdout } = call.details ?? {};
  const answers = [response, output, stdout, ...call.content.map((part) => ("Text" in part ? part.Text : null))].filter(
    (text): text is string => Boolean(text),
  );
  for (const text of answers) {
    for (const [action, pattern] of CARD_ANSWERS) {
      const match = pattern.exec(text);
      if (match !== null) return { ref: call.status === "Done" ? { action, id: match[1]!, harnessName: match[2]?.trim() ?? null } : null };
    }
  }
  if (call.status === "Failed" || (call.status === "Done" && answers.length > 0 && !call.child_thread_id)) return null;
  return { ref: null };
}

/** The child thread a call started, when the call says it. */
function spawnedBy(call: ToolCall): string | null {
  if (call.child_thread_id) return call.child_thread_id;
  const ref = cardCall(call)?.ref;
  return ref?.action === "spawned" ? ref.id : null;
}

/** Counts how many earlier `Spawned subagent` notices for the same harness preceded `noticeIndex`. */
function priorSpawnOrdinal(entries: ReadonlyArray<Entry>, noticeIndex: number, harness: Harness | null): number {
  return entries.slice(0, noticeIndex).filter((entry) => {
    if (!("Notice" in entry) || entry.Notice.error) return false;
    const parsed = parseSubagentNotice(entry.Notice.text);
    return parsed?.action === "spawned" && (harness === null || parsed.harness === harness);
  }).length;
}

/** The hidden `[m4code notice]` report prompt in an entry: whose it is, and its first line. */
function hiddenReport(entry: Entry | undefined): { childId: string; preview: string | null } | null {
  const match = entry !== undefined && "User" in entry ? HIDDEN_REPORT_RE.exec(entry.User.trim()) : null;
  return match === null ? null : { childId: match[1]!, preview: thoughtPreview(match[2]!, 96) || null };
}

/** The latest hidden report preview for `childId` among entries `[from, to)`. */
function latestReportPreview(entries: ReadonlyArray<Entry>, childId: string, from: number, to: number): string | null {
  for (let i = Math.min(to, entries.length) - 1; i >= from; i -= 1) {
    const report = hiddenReport(entries[i]);
    if (report?.childId === childId && report.preview !== null) return report.preview;
  }
  return null;
}

/** Reads the hidden report prompt right after a notice, if present. */
export function extractReportPreview(
  entries: ReadonlyArray<Entry>,
  noticeIndex: number,
): { childId: string | null; preview: string | null } {
  return hiddenReport(entries[noticeIndex + 1]) ?? { childId: null, preview: null };
}

/** Latest non-empty agent reply preview from a loaded child thread, used as the finished row's subtitle. */
function lastAgentPreview(detail: ThreadDetails | undefined): string | null {
  for (let i = (detail?.entries.length ?? 0) - 1; i >= 0; i -= 1) {
    const entry = detail!.entries[i]!;
    const line = "Agent" in entry ? thoughtPreview(entry.Agent, 96) : "";
    if (line !== "") return line;
  }
  return null;
}

/** Resolves a list of subagent notices in a group to live child threads (avoiding duplicate matches when titles repeat). */
export function resolveSubagentNotices(
  notices: ReadonlyArray<SubagentNoticeRow>,
  parentId: string,
  parentEntries: ReadonlyArray<Entry>,
  threads: Record<string, ThreadSummary>,
  details: Record<string, ThreadDetails>,
): ResolvedSubagentNotice[] {
  const parent = threads[parentId];
  const children = childThreads(parentId, threads);
  const claimed = new Set<string>();
  const spawnCalls = parentEntries.flatMap((entry, index) => {
    const id = "Tool" in entry ? spawnedBy(entry.Tool) : null;
    return id === null ? [] : [{ index, id }];
  });

  return notices.map((notice) => {
    const parsed = parseSubagentNotice(notice.text);
    const report = extractReportPreview(parentEntries, notice.index);

    /** The child a notice names only in words, from the closest thing to a name it has. */
    const findChild = (): ThreadSummary | undefined => {
      if (parsed?.action !== "spawned") return undefined;
      const matching = children.filter((child) => parsed.harness === null || child.harness === parsed.harness);
      const free = matching.filter((child) => !claimed.has(child.id));

      // Historical sessions without `notice.threadId`: recover the exact child id from a nearby spawn tool output.
      const distance = (call: { index: number }) => Math.abs(call.index - notice.index);
      const nearby = spawnCalls
        .filter(({ id }) => !claimed.has(id) && threads[id] !== undefined)
        .filter((call) => distance(call) <= 12 && (parsed.harness === null || threads[call.id]!.harness === parsed.harness))
        .sort((a, b) => distance(a) - distance(b))[0];
      if (nearby !== undefined) return threads[nearby.id];

      const title = parsed.title.toLowerCase();
      if (title !== "new session") {
        const named = (child: ThreadSummary) => child.title.trim().toLowerCase() === title;
        const byTitle = free.find(named) ?? matching.find(named);
        if (byTitle !== undefined) return byTitle;
      }

      // Fallback when a historical notice captured "New session" before the child's title was generated:
      // match by closest creation timestamp, else by spawn ordinal within the parent's entries.
      const at = notice.timestamp ?? null;
      if (at !== null) {
        const nearest = [...free].sort((a, b) => Math.abs(a.createdAt - at) - Math.abs(b.createdAt - at))[0];
        if (nearest !== undefined && Math.abs(nearest.createdAt - at) <= 60_000) return nearest;
      }
      const byOrdinal = matching[priorSpawnOrdinal(parentEntries, notice.index, parsed.harness)];
      return byOrdinal !== undefined && !claimed.has(byOrdinal.id) ? byOrdinal : free[0];
    };

    const child =
      (notice.threadId ? threads[notice.threadId] : undefined) ??
      (report.childId !== null ? threads[report.childId] : undefined) ??
      findChild();
    if (child !== undefined) claimed.add(child.id);

    const resolvedThreadId = child?.id ?? notice.threadId ?? report.childId ?? null;
    // A card whose subagent was resumed later shows what its own run came to, not what the subagent does now.
    const over = notice.until !== undefined;
    const reportPreview =
      (over ? null : report.preview) ??
      (resolvedThreadId !== null
        ? latestReportPreview(parentEntries, resolvedThreadId, notice.index, notice.until ?? parentEntries.length)
        : null);
    const action: SubagentNoticeAction = parsed?.action ?? "spawned";
    const scout = action === "scouted";
    const detail = child !== undefined && !over ? details[child.id] : undefined;
    const phase: SubagentPhase = child !== undefined && !over ? subagentPhaseOfStatus(child.status, child.statusReason) : "done";
    const timedOut = phase === "stopped" && /^timed out\b/i.test(child?.statusReason?.trim() ?? "");

    let subtitle: string;
    if (phase === "running") subtitle = subagentCurrentStep(child!, detail);
    else if (scout && phase === "done") subtitle = "Gathered context for this task";
    else if (scout && timedOut) subtitle = "Continued without context pack";
    else if (phase === "limited") subtitle = child?.statusReason ?? reportPreview ?? "Usage limit reached";
    else {
      subtitle =
        reportPreview ??
        lastAgentPreview(detail) ??
        (phase !== "done" ? subagentCurrentStep(child!, detail) : child?.model || (parsed?.harnessName ?? "Completed"));
    }

    const startedAt = child?.createdAt ?? notice.timestamp ?? null;
    const endedAt =
      phase === "running" || over
        ? null
        : child !== undefined && child.lastActivity >= child.createdAt
          ? child.lastActivity
          : notice.timestamp ?? null;
    const durationMs =
      startedAt !== null && endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : null;

    const timestamp = notice.timestamp ?? (phase === "running" ? child?.createdAt : child?.lastActivity) ?? null;

    return {
      key: notice.key,
      action,
      threadId: resolvedThreadId,
      harness: child?.harness ?? parsed?.harness ?? parent?.harness ?? "claude",
      // A scout's thread title is the host's working label; the card always says what it is.
      title: scout ? "Context scout" : (child?.title ?? parsed?.title ?? notice.text),
      subtitle,
      model: child?.model ?? null,
      scout,
      timedOut,
      phase,
      timestamp,
      startedAt,
      durationMs,
    };
  });
}

const PHASE_LABELS: Record<SubagentPhase, string> = {
  running: "Working",
  waiting: "Needs input",
  done: "Finished",
  limited: "Usage limit",
  failed: "Failed",
  stopped: "Stopped",
};

export function phaseLabel(phase: SubagentPhase, action: SubagentNoticeAction, timedOut: boolean): string {
  if (phase === "running" && action === "scouted") return "Scouting";
  if (phase === "done" && action === "scouted") return "Scouted";
  return timedOut ? "Timed out" : PHASE_LABELS[phase];
}

export function summarizeSubagentGroup(items: ReadonlyArray<ResolvedSubagentNotice>): SubagentGroupSummary {
  const allScouts = items.every((item) => item.scout);
  const count = (phase: SubagentPhase, timedOut = false) =>
    items.filter((item) => item.phase === phase && item.timedOut === timedOut).length;
  const running = count("running");
  const waiting = count("waiting");
  const limited = count("limited");
  const failed = count("failed");
  const breakdown = [
    [running, "working"],
    [waiting, "waiting"],
    [limited, "limited"],
    [failed, "failed"],
    [count("done"), "done"],
    [count("stopped", true), "timed out"],
    [count("stopped"), "stopped"],
  ] as const;

  const starts = items.flatMap((item) => item.startedAt ?? []);
  const startedAt = starts.length > 0 ? Math.min(...starts) : null;
  const ends = items.flatMap((item) => (item.startedAt !== null && item.durationMs !== null ? item.startedAt + item.durationMs : []));

  return {
    heading: plural(items.length, allScouts ? "context scout" : "subagent"),
    breakdown: breakdown.flatMap(([some, what]) => (some > 0 ? `${some} ${what}` : [])).join(" · "),
    tone: running > 0 ? "running" : waiting + limited > 0 ? "waiting" : failed > 0 ? "failed" : "done",
    startedAt,
    durationMs: running === 0 && startedAt !== null && ends.length > 0 ? Math.max(...ends) - startedAt : null,
  };
}
