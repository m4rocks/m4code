import { HARNESSES, harnessLabel } from "@/lib/harness";
import type { Harness } from "@/protocol/Harness";
import type { NoticeEvent } from "@/protocol/NoticeEvent";

/**
 * Classifies chat notices so each kind gets its own icon and accent colour. Structured `NoticeEvent` metadata wins when
 * present; text patterns cover plain host notices (stops, handoffs, compactions, fresh sessions, rate limits).
 */

export type NoticeKindKey = "error" | "handoff" | "compaction" | "fresh" | "limit" | "stopped" | "subagent" | "review" | "info";

interface Notice {
  text: string;
  error: boolean;
  event: NoticeEvent | null;
}

/** The words providers use for a spent usage window or m4code's usage pace notices. */
const LIMIT_RE =
  /(usage limit|usage pacing|rate limit|rate_limit_error|429 too many requests|http 429|resets at|resets in|limit reached|quota reached|quota exceeded|(?:hit|reached) your [\w-]+ limit)/i;

const KIND_BY_TEXT: readonly [NoticeKindKey, RegExp][] = [
  ["handoff", /^(Handed off|Handing over|Handoff)\b/i],
  ["compaction", /^(Compacting|Compacted|Context compact(?:ion|ed))\b/i],
  ["fresh", /^Continued from\b/i],
  ["stopped", /^(Stopped\.?|Interrupted\.?|Turn stopped|Cancelled\.?)$/i],
  ["subagent", /^(Spawned subagent\b|Context scout\b|Subagent\b.*(?:reported back|hit a usage limit))/i],
];

export function classifyNotice({ text, error, event }: Notice): { kind: NoticeKindKey; active: boolean } {
  const trimmed = text.trim();
  // A review's words are the reviewer's, which may speak of limits or errors in the code.
  if (event?.kind === "Review") return { kind: "review", active: event.active };
  // The host reports a usage limit as a failed turn, so the limit check comes before the generic error.
  if (LIMIT_RE.test(trimmed)) return { kind: "limit", active: false };
  if (error) return { kind: "error", active: false };
  const named = event?.kind.toLowerCase();
  const kind = KIND_BY_TEXT.find(([key, pattern]) => key === named || pattern.test(trimmed))?.[0] ?? "info";
  return { kind, active: kind === named && event!.active };
}

/** `scouted` is a Context Scout: a hidden read-only side session, shown as a card that never opens a pane. */
export type SubagentNoticeAction = "spawned" | "reported" | "limited" | "scouted";

export interface ParsedSubagentNotice {
  action: SubagentNoticeAction;
  title: string;
  harnessName: string;
  harness: Harness | null;
}

/** Each notice's own words, then the subagent's title and its harness. */
const SUBAGENT_NOTICES: readonly [SubagentNoticeAction, RegExp][] = [
  ["scouted", /^(Context scout)\s*\(([^()]+)\)\.?$/i],
  ["spawned", /^Spawned subagent\s+(.+?)\s*\(([^()]+)\)\.?$/i],
  ["reported", /^Subagent\s+(.+?)\s*\(([^()]+)\)\s+reported back\.?$/i],
  ["limited", /^Subagent\s+(.+?)\s*\(([^()]+)\)\s+hit a usage limit\.?$/i],
];

export function harnessFromName(name: string): Harness | null {
  const normalized = name.trim().toLowerCase();
  return HARNESSES.find((id) => id === normalized || harnessLabel(id).toLowerCase() === normalized) ?? null;
}

export function parseSubagentNotice(text: string): ParsedSubagentNotice | null {
  for (const [action, pattern] of SUBAGENT_NOTICES) {
    const match = pattern.exec(text.trim());
    if (match === null) continue;
    const harnessName = match[2]!.trim();
    const title = action === "scouted" ? "Context scout" : match[1]!.trim();
    return { action, title, harnessName, harness: harnessFromName(harnessName) };
  }
  return null;
}

/** What an informational notice did, for its step inside a turn's trace and the summary above the collapsed trace. */
export type NoticeStepKind = "compaction" | "handoff" | "worktree" | "advisor" | "pacing";

export interface NoticeStepInfo {
  kind: NoticeStepKind;
  /** Lowercase words for the summary line (`compacted`, `moved into worktree`). */
  label: string;
  active: boolean;
  /** Compactions, handoffs and worktree moves change what the agent works with, so they draw a divider in the trace. */
  boundary: boolean;
}

/**
 * The step an informational notice becomes inside the turn's trace; null for one that stays in the conversation on its
 * own: errors, stops, blocking limits, fresh-session links and subagent cards. Structured `NoticeEvent` metadata wins;
 * the host's fixed wording covers the rest and every session saved before.
 */
export function noticeStep(row: Notice): NoticeStepInfo | null {
  if (row.error) return null;
  const { kind, active } = classifyNotice(row);
  const text = row.text.trim();
  if (kind === "compaction") return { kind, label: active ? "compacting" : "compacted", active, boundary: true };
  if (kind === "handoff") return { kind, label: active ? "handing off" : "handed off", active, boundary: true };
  if (kind === "limit") {
    // Only pacing and approaching-limit hints can move inside the trace.
    if (!/^(Usage pacing is (ahead|running high)|Approaching\b.*\busage limit)/i.test(text)) return null;
    return { kind: "pacing", label: /^Approaching\b/i.test(text) ? "near usage limit" : "usage pacing", active, boundary: false };
  }
  if (kind !== "info") return null;
  if (/^(Moved|Followed the agent)\b.*\b(worktree|main checkout)\b/i.test(text)) {
    const label = /main checkout/i.test(text) ? "moved to main checkout" : "moved into worktree";
    return { kind: "worktree", label, active, boundary: true };
  }
  if (/^Nudged the agent to consult the advisor\b/i.test(text)) return { kind: "advisor", label: "advisor nudged", active, boundary: false };
  return null;
}
