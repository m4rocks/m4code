import type { ToolCall } from "@/protocol/ToolCall";

import { plural, thoughtPreview } from "../markdown/markdown.logic";
import type { ActivityStep } from "./fold.logic";
import type { NoticeStepKind } from "./notice.logic";
import { isHarnessStartCall, titleInCwd, toolAction, type ToolAction } from "./timeline.logic";

export type ToolStep = Extract<ActivityStep, { kind: "tool" }>;

const EXPLORATIONS: readonly ToolAction[] = ["read", "search", "fetch"];

function isExplorationStep(step: ActivityStep): step is ToolStep {
  return step.kind === "tool" && EXPLORATIONS.includes(toolAction(step.call.kind));
}

export function stepExpandKey(step: ActivityStep): string {
  return `${step.kind}:${step.kind === "tool" ? step.call.id : step.index}`;
}

/** Primary file path associated with an edit or read tool call, if any. */
function callPrimaryPath(call: ToolCall): string | null {
  for (const part of call.content) {
    if ("Diff" in part && part.Diff.path) return part.Diff.path;
  }
  return call.locations[0]?.[0] ?? null;
}

/** A step in one line, for the live tail under a working trace: the command, the tool, or the start of the words. */
export function stepLine(step: ActivityStep, cwd: string | null): string {
  switch (step.kind) {
    case "tool": {
      const command = step.call.details?.command?.split(/\r?\n/)[0]?.trim();
      return toolAction(step.call.kind) === "execute" && command ? command : titleInCwd(step.call, cwd);
    }
    case "thought":
      return thoughtPreview(step.text, 120) || "Thinking";
    case "commentary":
      return thoughtPreview(step.text, 120);
    case "notice":
      return step.text.trim();
  }
}

export function toolFailed(call: ToolCall): boolean {
  return call.status === "Failed" || (toolAction(call.kind) === "execute" && (call.details?.exit_code ?? 0) !== 0);
}

/** How many steps failed: a failed tool call, or a command that exited with an error. */
export function failedSteps(steps: ActivityStep[]): number {
  return steps.filter((step) => step.kind === "tool" && toolFailed(step.call)).length;
}

/** What a finished turn did, in a few words (`edited 2 files, ran 12 commands`); null when there is nothing to count. */
export function workSummary(steps: ActivityStep[]): string | null {
  // Files, not edits: three edits to one file are one file.
  const editedPaths = new Set<string>();
  let edits = 0;
  let commands = 0;
  let explored = 0;
  let otherTools = 0;
  for (const step of steps) {
    if (step.kind !== "tool" || isHarnessStartCall(step.call)) continue;
    const action = toolAction(step.call.kind);
    if (action === "edit") {
      const path = callPrimaryPath(step.call);
      if (path === null) edits += 1;
      else editedPaths.add(path);
    } else if (action === "execute") commands += 1;
    else if (EXPLORATIONS.includes(action)) explored += 1;
    else otherTools += 1;
  }
  edits += editedPaths.size;
  const parts = [edits > 0 && `edited ${plural(edits, "file")}`, commands > 0 && `ran ${plural(commands, "command")}`].filter(Boolean);
  if (parts.length > 0) return parts.join(", ");
  if (explored > 0) return `explored ${plural(explored, "item")}`;
  return otherTools > 0 ? `used ${plural(otherTools, "tool")}` : null;
}

/** A run of reads, searches and fetches, counted: `Read 3 files, 2 searches`. */
export function explorationSummary(steps: ToolStep[]): string {
  const count = (action: ToolAction) => steps.filter((step) => toolAction(step.call.kind) === action).length;
  const reads = count("read");
  const searches = count("search");
  const fetches = count("fetch");
  return [
    reads > 0 && `Read ${plural(reads, "file")}`,
    searches > 0 && plural(searches, "search", "searches"),
    fetches > 0 && plural(fetches, "fetch", "fetches"),
  ]
    .filter(Boolean)
    .join(", ");
}

/** The expanded list, with each run of two or more reads, searches and fetches as one quiet exploration row. */
export function groupExpandedSteps(steps: ActivityStep[]): (ActivityStep | ToolStep[])[] {
  const out: (ActivityStep | ToolStep[])[] = [];
  for (const step of steps) {
    const last = out.at(-1);
    if (!isExplorationStep(step) || last === undefined) out.push(step);
    else if (Array.isArray(last)) last.push(step);
    else if (isExplorationStep(last)) out[out.length - 1] = [last, step];
    else out.push(step);
  }
  return out;
}

export interface NoticeSummary {
  /** Each kind once, in the order it first happened, for the icon stack. */
  kinds: NoticeStepKind[];
  /** `Advisor nudged, moved into worktree, compacted ×2`. */
  text: string;
}

/** The notices inside a trace in one line, for above it while it is closed; null when it holds none. */
export function noticeSummary(steps: ActivityStep[]): NoticeSummary | null {
  const kinds: NoticeStepKind[] = [];
  const counts = new Map<string, number>();
  for (const step of steps) {
    if (step.kind !== "notice") continue;
    if (!kinds.includes(step.notice.kind)) kinds.push(step.notice.kind);
    counts.set(step.notice.label, (counts.get(step.notice.label) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  const text = [...counts].map(([label, count]) => (count > 1 ? `${label} \u00d7${count}` : label)).join(", ");
  return { kinds, text: text.charAt(0).toUpperCase() + text.slice(1) };
}
