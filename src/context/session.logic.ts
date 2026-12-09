import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { LimitPolicy } from "@/protocol/LimitPolicy";

/**
 * What happens when a usage window runs out (D48), one choice in Settings for every session, and the
 * harnesses' names.
 */

export type LimitKind = "pause" | "autoResume" | "handoff";

const HARNESS_LABELS: Record<Harness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/** The product name of a harness, as its own brand writes it. */
export function harnessLabel(harness: Harness): string {
  return HARNESS_LABELS[harness];
}

export const LIMIT_KINDS: LimitKind[] = ["pause", "autoResume", "handoff"];

export interface HandoffTarget {
  harness: Harness;
  model: string | null;
}

export function limitKindLabel(kind: LimitKind): string {
  switch (kind) {
    case "pause":
      return "Pause";
    case "autoResume":
      return "Auto-resume";
    case "handoff":
      return "Hand off";
  }
}

export function limitKindHint(kind: LimitKind): string {
  switch (kind) {
    case "pause":
      return "The turn stops and waits for you when the window runs out.";
    case "autoResume":
      return "The turn resumes by itself once the window reopens.";
    case "handoff":
      return "Another harness takes the turn over with the conversation so far.";
  }
}

export function toPolicy(kind: LimitKind, target: HandoffTarget | null): LimitPolicy | null {
  switch (kind) {
    case "pause":
      return { kind: "pause" };
    case "autoResume":
      return { kind: "autoResume" };
    case "handoff":
      return target === null ? null : { kind: "handoff", harness: target.harness, model: target.model };
  }
}

/** The first harness that can actually run, so switching to hand off picks something workable. */
export function defaultHandoffTarget(harnesses: HarnessInfo[]): HandoffTarget | null {
  const runnable =
    harnesses.find((info) => info.enabled && info.problem === null) ??
    harnesses.find((info) => info.enabled) ??
    harnesses[0];
  return runnable === undefined ? null : { harness: runnable.harness, model: null };
}
