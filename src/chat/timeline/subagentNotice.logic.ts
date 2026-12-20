import { HARNESSES, harnessLabel } from "@/lib/harness";
import type { Entry } from "@/protocol/Entry";
import type { Harness } from "@/protocol/Harness";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ThreadDetails } from "@/runtime/store";
import { subagentCurrentStep, subagentPhaseOfStatus, type SubagentPhase } from "@/subagent/subagent.logic";

import { thoughtPreview, type TimelineRow } from "./timeline.logic";

/**
 * Pure parsing, matching, and summary helpers for subagent notices in the chat timeline.
 * Turns plain host notices (`Spawned subagent Foo (Codex).`, `Subagent Foo (Codex) reported back.`)
 * into rich, live-linked rows that group consecutive spawns into one collapsible stack.
 */

/** `scouted` is a Context Scout: a hidden read-only side session, shown as a card that never opens a pane. */
export type SubagentNoticeAction = "spawned" | "reported" | "limited" | "scouted";

export interface ParsedSubagentNotice {
  action: SubagentNoticeAction;
  title: string;
  harnessName: string;
  harness: Harness | null;
}

export interface ResolvedSubagentNotice {
  key: string;
  index: number;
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
  tone: "running" | "failed" | "waiting" | "done";
  anyRunning: boolean;
  /** Earliest start among running subagents, for the live ticking elapsed clock. */
  startedAt: number | null;
  /** Settled wall-clock span (earliest start to latest activity) once no subagent is running. */
  durationMs: number | null;
}

const SPAWNED_RE = /^Spawned subagent\s+(.+?)\s*\(([^()]+)\)\.?$/i;
const REPORTED_RE = /^Subagent\s+(.+?)\s*\(([^()]+)\)\s+reported back\.?$/i;
const LIMITED_RE = /^Subagent\s+(.+?)\s*\(([^()]+)\)\s+hit a usage limit\.?$/i;
const SCOUT_RE = /^Context scout\s*\(([^()]+)\)\.?$/i;
const HIDDEN_REPORT_RE = /^\[m4code notice\]\s+Subagent\s+(\S+)\s+\([^)]+\)\s+(?:reported back|ran out of usage and could not finish):\s*\n+([\s\S]+)$/i;
const STARTED_SUBAGENT_RE = /Started subagent\s+(\S+)\s+on\s+([^.\n]+)/i;

export function harnessFromName(name: string): Harness | null {
  const normalized = name.trim().toLowerCase();
  return HARNESSES.find((id) => id === normalized || harnessLabel(id).toLowerCase() === normalized) ?? null;
}

export function parseSubagentNotice(text: string): ParsedSubagentNotice | null {
  const trimmed = text.trim();
  const scouted = SCOUT_RE.exec(trimmed);
  if (scouted !== null) {
    const harnessName = scouted[1]!.trim();
    return { action: "scouted", title: "Context scout", harnessName, harness: harnessFromName(harnessName) };
  }
  const spawned = SPAWNED_RE.exec(trimmed);
  if (spawned !== null) {
    const title = spawned[1]!.trim();
    const harnessName = spawned[2]!.trim();
    return { action: "spawned", title, harnessName, harness: harnessFromName(harnessName) };
  }
  const reported = REPORTED_RE.exec(trimmed);
  if (reported !== null) {
    const title = reported[1]!.trim();
    const harnessName = reported[2]!.trim();
    return { action: "reported", title, harnessName, harness: harnessFromName(harnessName) };
  }
  const limited = LIMITED_RE.exec(trimmed);
  if (limited !== null) {
    const title = limited[1]!.trim();
    const harnessName = limited[2]!.trim();
    return { action: "limited", title, harnessName, harness: harnessFromName(harnessName) };
  }
  return null;
}

/** True when a tool call only exists to spawn a subagent, so parallel spawns don't split a subagent group. */
export function isSubagentSpawnTool(call: ToolCall): boolean {
  if (Boolean(call.subagent) || Boolean(call.child_thread_id)) return true;
  return /spawn_subagent/i.test(call.title);
}

export interface SpawnToolRef {
  id: string;
  harnessName: string | null;
}

/** Extracts the spawned child thread id (and harness name, if present) from a subagent spawn tool call. */
export function extractSpawnToolRef(call: ToolCall): SpawnToolRef | null {
  if (call.child_thread_id) {
    return { id: call.child_thread_id, harnessName: null };
  }
  if (!isSubagentSpawnTool(call)) return null;
  const texts: string[] = [];
  if (call.details?.response) texts.push(call.details.response);
  if (call.details?.output) texts.push(call.details.output);
  if (call.details?.stdout) texts.push(call.details.stdout);
  for (const part of call.content) {
    if ("Text" in part && part.Text.length > 0) texts.push(part.Text);
  }
  for (const text of texts) {
    const match = STARTED_SUBAGENT_RE.exec(text);
    if (match !== null) {
      return { id: match[1]!, harnessName: match[2]?.trim() ?? null };
    }
  }
  return null;
}

/** Extracts child thread ids emitted by `spawn_subagent` or native subagent tool calls in `parentEntries`. */
function spawnToolChildIds(entries: ReadonlyArray<Entry>): Array<{ index: number; id: string }> {
  const found: Array<{ index: number; id: string }> = [];
  entries.forEach((entry, index) => {
    if (!("Tool" in entry)) return;
    const ref = extractSpawnToolRef(entry.Tool);
    if (ref !== null) found.push({ index, id: ref.id });
  });
  return found;
}

/** Counts how many earlier `Spawned subagent` notices for the same harness preceded `noticeIndex`. */
function priorSpawnOrdinal(
  entries: ReadonlyArray<Entry>,
  noticeIndex: number,
  harness: Harness | null,
): number {
  let ordinal = 0;
  for (let i = 0; i < Math.min(noticeIndex, entries.length); i += 1) {
    const entry = entries[i]!;
    if (!("Notice" in entry) || entry.Notice.error) continue;
    const parsed = parseSubagentNotice(entry.Notice.text);
    if (parsed?.action === "spawned" && (harness === null || parsed.harness === harness)) {
      ordinal += 1;
    }
  }
  return ordinal;
}

/** Finds the latest hidden `[m4code notice]` report preview for `childId` in `entries`. */
export function latestReportPreviewForChild(
  entries: ReadonlyArray<Entry>,
  childId: string,
): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (!("User" in entry)) continue;
    const match = HIDDEN_REPORT_RE.exec(entry.User.trim());
    if (match !== null && match[1] === childId) {
      const preview = thoughtPreview(match[2]!, 96);
      if (preview.length > 0) return preview;
    }
  }
  return null;
}

/** Reads the hidden `[m4code notice]` report prompt right after a `reported back` notice, if present. */
export function extractReportPreview(
  entries: ReadonlyArray<Entry>,
  noticeIndex: number,
): { childId: string | null; preview: string | null } {
  const next = entries[noticeIndex + 1];
  if (next === undefined || !("User" in next)) return { childId: null, preview: null };
  const match = HIDDEN_REPORT_RE.exec(next.User.trim());
  if (match === null) return { childId: null, preview: null };
  const preview = thoughtPreview(match[2]!, 96);
  return { childId: match[1]!, preview: preview.length > 0 ? preview : null };
}

/** Latest non-empty agent reply preview from a loaded child thread, used as the finished row's subtitle. */
function lastAgentPreview(detail: ThreadDetails | undefined): string | null {
  if (detail === undefined) return null;
  for (let i = detail.entries.length - 1; i >= 0; i -= 1) {
    const entry = detail.entries[i]!;
    if ("Agent" in entry && entry.Agent.trim().length > 0) {
      const line = thoughtPreview(entry.Agent, 96);
      if (line.length > 0) return line;
    }
  }
  return null;
}

/** Resolves a list of subagent notices in a group to live child threads (avoiding duplicate matches when titles repeat). */
export function resolveSubagentNotices(
  notices: ReadonlyArray<Extract<TimelineRow, { kind: "notice" }>>,
  parentId: string,
  parentEntries: ReadonlyArray<Entry>,
  threads: Record<string, ThreadSummary>,
  details: Record<string, ThreadDetails>,
): ResolvedSubagentNotice[] {
  const parent = threads[parentId];
  const children = Object.values(threads)
    .filter((thread) => thread.parentId === parentId && !thread.side)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  const claimed = new Set<string>();
  const toolChildren = spawnToolChildIds(parentEntries);

  return notices.map((notice) => {
    const parsed = parseSubagentNotice(notice.text);
    const report = extractReportPreview(parentEntries, notice.index);

    let child: ThreadSummary | undefined;
    if (notice.threadId && threads[notice.threadId] !== undefined) {
      child = threads[notice.threadId];
      claimed.add(child.id);
    } else if (report.childId !== null && threads[report.childId] !== undefined) {
      child = threads[report.childId];
      claimed.add(child.id);
    } else if (parsed !== null && parsed.action !== "scouted") {
      const harnessMatches = (candidate: ThreadSummary) =>
        parsed.harness === null || candidate.harness === parsed.harness;

      // Historical sessions without `notice.threadId`: recover the exact child id from a nearby spawn tool output.
      if (parsed.action === "spawned") {
        const nearby = toolChildren
          .filter(
            (tc) =>
              !claimed.has(tc.id) &&
              Math.abs(tc.index - notice.index) <= 12 &&
              threads[tc.id] !== undefined &&
              harnessMatches(threads[tc.id]!),
          )
          .sort((a, b) => Math.abs(a.index - notice.index) - Math.abs(b.index - notice.index))[0];
        if (nearby !== undefined) {
          child = threads[nearby.id];
          claimed.add(nearby.id);
        }
      }

      const normalizedTitle = parsed.title.toLowerCase();
      if (child === undefined && normalizedTitle !== "new session") {
        const byTitle =
          children.find(
            (candidate) =>
              !claimed.has(candidate.id) &&
              candidate.title.trim().toLowerCase() === normalizedTitle &&
              harnessMatches(candidate),
          ) ??
          children.find(
            (candidate) =>
              candidate.title.trim().toLowerCase() === normalizedTitle && harnessMatches(candidate),
          );
        if (byTitle !== undefined) {
          child = byTitle;
          claimed.add(byTitle.id);
        }
      }

      // Fallback when a historical notice captured "New session" before the child's title was generated:
      // match by closest creation timestamp, else by spawn ordinal within the parent's entries.
      if (child === undefined) {
        const pool = children.filter((candidate) => !claimed.has(candidate.id) && harnessMatches(candidate));
        if (notice.timestamp !== null && notice.timestamp !== undefined && pool.length > 0) {
          const ts = notice.timestamp;
          const nearest = [...pool].sort((a, b) => Math.abs(a.createdAt - ts) - Math.abs(b.createdAt - ts))[0]!;
          if (Math.abs(nearest.createdAt - ts) <= 60_000) {
            child = nearest;
            claimed.add(nearest.id);
          }
        }
        if (child === undefined && parsed.action === "spawned") {
          const sameHarness = children.filter(harnessMatches);
          const ordinal = priorSpawnOrdinal(parentEntries, notice.index, parsed.harness);
          const byOrdinal = sameHarness[ordinal];
          if (byOrdinal !== undefined && !claimed.has(byOrdinal.id)) {
            child = byOrdinal;
            claimed.add(byOrdinal.id);
          } else if (pool.length > 0) {
            child = pool[0]!;
            claimed.add(child.id);
          }
        }
      }
    }

    const resolvedThreadId = child?.id ?? notice.threadId ?? report.childId ?? null;
    const reportPreview =
      report.preview ??
      (resolvedThreadId !== null ? latestReportPreviewForChild(parentEntries, resolvedThreadId) : null);
    const action: SubagentNoticeAction = parsed?.action ?? "spawned";
    const harness: Harness = child?.harness ?? parsed?.harness ?? parent?.harness ?? "claude";
    const scout = action === "scouted";
    // A scout's thread title is the host's working label; the card always says what it is.
    const title = scout ? "Context scout" : (child?.title ?? parsed?.title ?? notice.text);
    const detail = child !== undefined ? details[child.id] : undefined;

    const phase: SubagentPhase =
      child !== undefined
        ? subagentPhaseOfStatus(child.status, child.statusReason)
        : action === "limited"
          ? "limited"
          : "done";
    const timedOut =
      phase === "stopped" &&
      child?.statusReason !== null &&
      child?.statusReason !== undefined &&
      /^timed out\b/i.test(child.statusReason.trim());

    let subtitle: string;
    if (phase === "running" && child !== undefined) {
      subtitle = subagentCurrentStep(child, detail);
    } else if (scout && phase === "done") {
      subtitle = "Gathered context for this task";
    } else if (scout && timedOut) {
      subtitle = "Continued without context pack";
    } else if (phase === "limited") {
      subtitle = child?.statusReason ?? reportPreview ?? "Usage limit reached";
    } else if (reportPreview !== null) {
      subtitle = reportPreview;
    } else {
      const replyPreview = lastAgentPreview(detail);
      if (replyPreview !== null) {
        subtitle = replyPreview;
      } else if (child !== undefined && phase !== "done") {
        subtitle = subagentCurrentStep(child, detail);
      } else if (child?.model) {
        subtitle = child.model;
      } else {
        subtitle = parsed?.harnessName ?? (action === "reported" ? "Reported back" : "Completed");
      }
    }

    const startedAt = child?.createdAt ?? notice.timestamp ?? null;
    const endedAt =
      phase === "running"
        ? null
        : child !== undefined && child.lastActivity >= child.createdAt
          ? child.lastActivity
          : notice.timestamp ?? null;
    const durationMs =
      startedAt !== null && endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : null;

    const timestamp =
      phase === "running"
        ? notice.timestamp ?? child?.createdAt ?? null
        : notice.timestamp ?? child?.lastActivity ?? child?.createdAt ?? null;

    return {
      key: notice.key,
      index: notice.index,
      action,
      threadId: resolvedThreadId,
      harness,
      title,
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

export function phaseLabel(phase: SubagentPhase, action: SubagentNoticeAction, timedOut = false): string {
  switch (phase) {
    case "running":
      return action === "scouted" ? "Scouting" : "Working";
    case "waiting":
      return "Needs input";
    case "done":
      return action === "reported" ? "Reported" : action === "scouted" ? "Scouted" : "Finished";
    case "limited":
      return "Usage limit";
    case "failed":
      return "Failed";
    case "stopped":
      return timedOut ? "Timed out" : "Stopped";
  }
}

export function summarizeSubagentGroup(items: ReadonlyArray<ResolvedSubagentNotice>): SubagentGroupSummary {
  const count = items.length;
  const allReported = count > 0 && items.every((item) => item.action === "reported");
  const allLimited = count > 0 && items.every((item) => item.action === "limited");
  const allScouts = count > 0 && items.every((item) => item.scout);
  const heading = allScouts
    ? `${count} ${count === 1 ? "context scout" : "context scouts"}`
    : allLimited
    ? `${count} ${count === 1 ? "subagent" : "subagents"} hit usage limit`
    : allReported
      ? `${count} ${count === 1 ? "subagent" : "subagents"} reported`
      : `${count} ${count === 1 ? "subagent" : "subagents"}`;

  let running = 0;
  let waiting = 0;
  let limited = 0;
  let done = 0;
  let failed = 0;
  let timedOut = 0;
  let stopped = 0;
  for (const item of items) {
    if (item.phase === "running") running += 1;
    else if (item.phase === "waiting") waiting += 1;
    else if (item.phase === "limited") limited += 1;
    else if (item.phase === "done") done += 1;
    else if (item.phase === "failed") failed += 1;
    else if (item.timedOut) timedOut += 1;
    else stopped += 1;
  }

  const parts: string[] = [];
  if (running > 0) parts.push(`${running} working`);
  if (waiting > 0) parts.push(`${waiting} waiting`);
  if (limited > 0) parts.push(`${limited} limited`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (done > 0) parts.push(`${done} done`);
  if (timedOut > 0) parts.push(`${timedOut} timed out`);
  if (stopped > 0) parts.push(`${stopped} stopped`);

  const tone: SubagentGroupSummary["tone"] =
    running > 0 ? "running" : waiting > 0 || limited > 0 ? "waiting" : failed > 0 ? "failed" : "done";

  const starts = items.map((item) => item.startedAt).filter((value): value is number => value !== null);
  const startedAt = starts.length > 0 ? Math.min(...starts) : null;

  let durationMs: number | null = null;
  if (running === 0 && startedAt !== null) {
    const ends = items
      .map((item) => (item.startedAt !== null && item.durationMs !== null ? item.startedAt + item.durationMs : null))
      .filter((value): value is number => value !== null);
    if (ends.length > 0) {
      durationMs = Math.max(0, Math.max(...ends) - startedAt);
    }
  }

  return {
    heading,
    breakdown: parts.join(" · "),
    tone,
    anyRunning: running > 0,
    startedAt,
    durationMs,
  };
}
