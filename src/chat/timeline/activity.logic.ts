import type { ToolCall } from "@/protocol/ToolCall";

import { thoughtKey, toolKey } from "./expand.logic";
import type { ActivityStep } from "./fold.logic";
import type { NoticeStepKind } from "./notice.logic";
import { isHarnessStartCall, thoughtPreview, titleInCwd, toolAction } from "./timeline.logic";

export function isExplorationStep(step: ActivityStep): step is Extract<ActivityStep, { kind: "tool" }> {
  if (step.kind !== "tool") return false;
  const action = toolAction(step.call.kind);
  return action === "read" || action === "search" || action === "fetch";
}

export function isFailedCommand(step: ActivityStep): step is Extract<ActivityStep, { kind: "tool" }> {
  if (step.kind !== "tool") return false;
  if (toolAction(step.call.kind) !== "execute") return false;
  if (step.call.status === "Failed") return true;
  const code = step.call.details?.exit_code;
  return code !== null && code !== undefined && code !== 0;
}

export function stepExpandKey(step: ActivityStep): string {
  switch (step.kind) {
    case "tool":
      return toolKey(step.call.id);
    case "thought":
      return thoughtKey(step.index);
    case "commentary":
      return `commentary:${step.index}`;
    case "notice":
      return `notice:${step.index}`;
  }
}

/** Primary file path associated with an edit or read tool call, if any. */
function callPrimaryPath(call: ToolCall): string | null {
  for (const part of call.content) {
    if ("Diff" in part && part.Diff.path) return part.Diff.path;
  }
  const firstLoc = call.locations[0]?.[0];
  return firstLoc ?? null;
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

/** How many steps failed: a failed tool call, or a command that exited with an error. */
export function failedSteps(steps: ActivityStep[]): number {
  return steps.filter((step) => step.kind === "tool" && (step.call.status === "Failed" || isFailedCommand(step))).length;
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
    } else if (action === "execute") {
      commands += 1;
    } else if (action === "read" || action === "search" || action === "fetch") {
      explored += 1;
    } else {
      otherTools += 1;
    }
  }
  edits += editedPaths.size;
  const parts: string[] = [];
  if (edits > 0) parts.push(`edited ${edits} ${edits === 1 ? "file" : "files"}`);
  if (commands > 0) parts.push(`ran ${commands} ${commands === 1 ? "command" : "commands"}`);
  if (parts.length === 0 && explored > 0) parts.push(`explored ${explored} ${explored === 1 ? "item" : "items"}`);
  if (parts.length === 0 && otherTools > 0) parts.push(`used ${otherTools} ${otherTools === 1 ? "tool" : "tools"}`);
  return parts.length === 0 ? null : parts.join(", ");
}

/** A run of reads, searches and fetches, counted: `Read 3 files, 2 searches`. */
export function explorationSummary(steps: ActivityStep[]): string {
  const count = (action: string) => steps.filter((s) => s.kind === "tool" && toolAction(s.call.kind) === action).length;
  const reads = count("read");
  const searches = count("search");
  const fetches = count("fetch");
  return [
    reads > 0 && `Read ${reads} ${reads === 1 ? "file" : "files"}`,
    searches > 0 && `${searches} ${searches === 1 ? "search" : "searches"}`,
    fetches > 0 && `${fetches} ${fetches === 1 ? "fetch" : "fetches"}`,
  ]
    .filter(Boolean)
    .join(", ");
}

export type ExpandedEntry =
  | { kind: "exploration"; key: string; steps: Extract<ActivityStep, { kind: "tool" }>[] }
  | { kind: "step"; key: string; step: ActivityStep };

/** Merge consecutive reads/searches/fetches (2+) into one quiet exploration row in the expanded list. */
export function groupExpandedSteps(steps: ActivityStep[]): ExpandedEntry[] {
  const out: ExpandedEntry[] = [];
  let buf: Extract<ActivityStep, { kind: "tool" }>[] = [];

  const flush = () => {
    if (buf.length === 0) return;
    if (buf.length === 1) {
      out.push({ kind: "step", key: buf[0]!.key, step: buf[0]! });
    } else {
      out.push({ kind: "exploration", key: `exp-${buf[0]!.key}`, steps: buf });
    }
    buf = [];
  };

  for (const step of steps) {
    if (isExplorationStep(step)) {
      buf.push(step);
    } else {
      flush();
      out.push({ kind: "step", key: step.key, step });
    }
  }
  flush();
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
