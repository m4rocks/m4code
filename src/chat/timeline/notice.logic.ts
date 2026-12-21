import type { Harness } from "@/protocol/Harness";
import type { NoticeEvent } from "@/protocol/NoticeEvent";

/**
 * Classifies chat notices so each kind gets its own icon, accent colour, and optional eyebrow label.
 * Structured `NoticeEvent` metadata wins when present; text patterns cover plain host notices (stops,
 * handoffs, compactions, fresh sessions, rate limits).
 */

export type NoticeKindKey = "error" | "handoff" | "compaction" | "fresh" | "limit" | "stopped" | "subagent" | "info";

export type NoticeTone = NoticeKindKey | Harness;

export interface NoticeAppearance {
  kind: NoticeKindKey;
  tone: NoticeTone;
  eyebrow: string | null;
  active: boolean;
}

export function classifyNotice(input: {
  text: string;
  error: boolean;
  event: NoticeEvent | null;
}): NoticeAppearance {
  const { text, error, event } = input;
  const trimmed = text.trim();

  // The host reports a usage limit as a failed turn, so the limit check comes before the generic error.
  if (looksLikeLimit(trimmed)) {
    return { kind: "limit", tone: "limit", eyebrow: "Usage limit", active: false };
  }

  if (error) {
    return { kind: "error", tone: "error", eyebrow: "Error", active: false };
  }

  if (event?.kind === "Handoff" || /^(Handed off|Handing over|Handoff)\b/i.test(trimmed)) {
    const active = event?.kind === "Handoff" && event.active;
    return { kind: "handoff", tone: "handoff", eyebrow: active ? "Handing off" : "Handoff", active };
  }

  if (event?.kind === "Compaction" || /^(Compacting|Compacted|Context compact(?:ion|ed))\b/i.test(trimmed)) {
    const active = event?.kind === "Compaction" && event.active;
    return {
      kind: "compaction",
      tone: "compaction",
      eyebrow: active ? "Compacting context" : "Context compacted",
      active,
    };
  }

  if (/^Continued from\b/i.test(trimmed)) {
    return { kind: "fresh", tone: "fresh", eyebrow: "Fresh session", active: false };
  }

  if (/^(Stopped\.?|Interrupted\.?|Turn stopped|Cancelled\.?)$/i.test(trimmed)) {
    return { kind: "stopped", tone: "stopped", eyebrow: null, active: false };
  }

  if (/^(Spawned subagent\b|Context scout\b|Subagent\b.*(?:reported back|hit a usage limit))/i.test(trimmed)) {
    return { kind: "subagent", tone: "info", eyebrow: null, active: false };
  }

  return { kind: "info", tone: "info", eyebrow: null, active: false };
}

/** True for legacy host notices emitted when a subagent finished; superseded by the live spawn notice. */
export function isSubagentReportNotice(text: string): boolean {
  return /^Subagent\s+.+?\s*\([^()]+\)\s+(?:reported back|hit a usage limit)\.?$/i.test(text.trim());
}

/** The words providers use for a spent usage window or m4code's usage pace notices. */
function looksLikeLimit(text: string): boolean {
  return /(usage limit|usage pacing|rate limit|rate_limit_error|429 too many requests|http 429|resets at|resets in|limit reached|quota reached|quota exceeded|(?:hit|reached) your [\w-]+ limit)/i.test(text);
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
export function noticeStep(row: { text: string; error: boolean; event: NoticeEvent | null }): NoticeStepInfo | null {
  if (row.error) return null;
  const appearance = classifyNotice(row);
  const text = row.text.trim();
  switch (appearance.kind) {
    case "error":
    case "stopped":
    case "fresh":
    case "subagent":
      return null;
    case "compaction":
      return { kind: "compaction", label: appearance.active ? "compacting" : "compacted", active: appearance.active, boundary: true };
    case "handoff":
      return { kind: "handoff", label: appearance.active ? "handing off" : "handed off", active: appearance.active, boundary: true };
    case "limit":
      // Only pacing and approaching-limit hints can move inside the trace.
      if (!/^(Usage pacing is (ahead|running high)|Approaching\b.*\busage limit)/i.test(text)) return null;
      return {
        kind: "pacing",
        label: /^Approaching\b/i.test(text) ? "near usage limit" : "usage pacing",
        active: false,
        boundary: false,
      };
    case "info":
      break;
  }
  if (/^(Moved|Followed the agent)\b.*\b(worktree|main checkout)\b/i.test(text)) {
    const label = /main checkout/i.test(text) ? "moved to main checkout" : "moved into worktree";
    return { kind: "worktree", label, active: false, boundary: true };
  }
  if (/^Nudged the agent to consult the advisor\b/i.test(text)) return { kind: "advisor", label: "advisor nudged", active: false, boundary: false };
  return null;
}
