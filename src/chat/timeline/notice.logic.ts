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

  if (event?.kind === "Compaction" || /^(Compacting|Compacted|Context compaction)\b/i.test(trimmed)) {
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

/** The words providers use for a spent usage window: "You've hit your 5-hour limit", "Individual quota reached". */
function looksLikeLimit(text: string): boolean {
  return /(usage limit|rate limit|rate_limit_error|429 too many requests|http 429|resets at|resets in|limit reached|quota reached|quota exceeded|(?:hit|reached) your [\w-]+ limit)/i.test(text);
}
