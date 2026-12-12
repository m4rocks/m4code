import type { ToolCall } from "@/protocol/ToolCall";

import { thoughtKey, toolKey } from "./expand.logic";
import type { ActivityStep } from "./fold.logic";
import { thoughtPreview, titleInCwd, toolAction, toolCallIsLive, toolOutput, toolTextContent } from "./timeline.logic";

export function isExplorationStep(step: ActivityStep): step is Extract<ActivityStep, { kind: "tool" }> {
  if (step.kind !== "tool") return false;
  const action = toolAction(step.call.kind);
  return action === "read" || action === "search" || action === "fetch";
}

function isMutationStep(step: ActivityStep): step is Extract<ActivityStep, { kind: "tool" }> {
  if (step.kind !== "tool") return false;
  const action = toolAction(step.call.kind);
  return action === "edit" || action === "execute";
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
  }
}

export function shortFileName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1) || normalized;
}

/** Primary file path associated with an edit or read tool call, if any. */
function callPrimaryPath(call: ToolCall): string | null {
  for (const part of call.content) {
    if ("Diff" in part && part.Diff.path) return part.Diff.path;
  }
  const firstLoc = call.locations[0]?.[0];
  return firstLoc ?? null;
}

/** Fast line-level addition/removal counts across all `Diff` parts of a tool call. */
export function diffStatsForCall(call: ToolCall): { added: number; removed: number } | null {
  let added = 0;
  let removed = 0;
  let hasDiff = false;

  for (const part of call.content) {
    if (!("Diff" in part)) continue;
    hasDiff = true;
    const oldLines = part.Diff.old === null || part.Diff.old === "" ? [] : part.Diff.old.split(/\r?\n/);
    const newLines = part.Diff.new === "" ? [] : part.Diff.new.split(/\r?\n/);
    // Trim common prefix and suffix, then count changed lines.
    let prefix = 0;
    const minLen = Math.min(oldLines.length, newLines.length);
    while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1;
    let oldEnd = oldLines.length;
    let newEnd = newLines.length;
    while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
      oldEnd -= 1;
      newEnd -= 1;
    }
    const oldMid = oldLines.slice(prefix, oldEnd);
    const newMid = newLines.slice(prefix, newEnd);
    // Match unchanged interior lines by multiset so insertions/deletions inside a hunk don't over-count.
    const counts = new Map<string, number>();
    for (const line of oldMid) counts.set(line, (counts.get(line) ?? 0) + 1);
    let shared = 0;
    for (const line of newMid) {
      const remaining = counts.get(line) ?? 0;
      if (remaining > 0) {
        counts.set(line, remaining - 1);
        shared += 1;
      }
    }
    removed += oldMid.length - shared;
    added += newMid.length - shared;
  }

  return hasDiff ? { added, removed } : null;
}

/** The files a block edited, once each in the order first touched, with their diff stats summed. */
export function editedFiles(
  steps: ActivityStep[],
): { path: string; stepKey: string; stats: { added: number; removed: number } | null }[] {
  const byPath = new Map<string, { path: string; stepKey: string; stats: { added: number; removed: number } | null }>();
  for (const step of steps) {
    if (step.kind !== "tool" || toolAction(step.call.kind) !== "edit") continue;
    const path = callPrimaryPath(step.call);
    if (path === null) continue;
    const stats = diffStatsForCall(step.call);
    const seen = byPath.get(path);
    if (seen === undefined) {
      byPath.set(path, { path, stepKey: stepExpandKey(step), stats });
    } else if (stats !== null) {
      seen.stats = {
        added: (seen.stats?.added ?? 0) + stats.added,
        removed: (seen.stats?.removed ?? 0) + stats.removed,
      };
    }
  }
  return [...byPath.values()];
}

/** Last `max` non-empty lines of a command's output (prefers stderr when failed). */
export function commandTailLines(call: ToolCall, max = 3): string[] {
  const failed = call.status === "Failed" || (call.details?.exit_code !== null && call.details?.exit_code !== undefined && call.details.exit_code !== 0);
  const raw =
    (failed && call.details?.stderr && call.details.stderr.trim().length > 0 ? call.details.stderr : null) ??
    toolOutput(call) ??
    toolTextContent(call).join("\n");
  if (!raw) return [];
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.length > 0);
  return lines.slice(-max);
}

/** Active verb line while a turn is running. */
export function liveHeadline(steps: ActivityStep[], cwd: string | null, streaming: boolean): string {
  if (steps.length === 0) return "Working…";
  const active =
    [...steps].reverse().find((step) => step.kind === "tool" && toolCallIsLive(step.call)) ??
    steps[steps.length - 1]!;
  if (active.kind === "thought") {
    return streaming ? "Thinking…" : "Working…";
  }
  if (active.kind === "commentary") {
    const preview = thoughtPreview(active.text, 72);
    return preview || "Working…";
  }
  const title = titleInCwd(active.call, cwd);
  const action = toolAction(active.call.kind);
  if (action === "execute") {
    const cmd = active.call.details?.command?.split(/\r?\n/)[0]?.trim();
    return cmd ? `Running ${cmd}` : title;
  }
  return title;
}

/** Outcome-first summary once a block settles. Failures are counted apart, so one failed command does not color it. */
export function settledHeadline(steps: ActivityStep[], stopped: boolean): string {
  if (steps.length === 0) return stopped ? "Stopped" : "Worked";

  // Files, not edits: three edits to one file are one file, as the chips beside the summary show it.
  const editedPaths = new Set<string>();
  let edits = 0;
  let commands = 0;
  let explored = 0;
  let otherTools = 0;
  let thoughts = 0;

  for (const step of steps) {
    if (step.kind === "thought") {
      thoughts += 1;
      continue;
    }
    if (step.kind === "commentary") continue;
    const action = toolAction(step.call.kind);
    if (action === "edit") {
      const path = callPrimaryPath(step.call);
      if (path === null) edits += 1;
      else editedPaths.add(path);
    }
    else if (action === "execute") {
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
  if (parts.length === 0) {
    if (explored > 0) parts.push(`explored ${explored} ${explored === 1 ? "item" : "items"}`);
    else if (otherTools > 0) parts.push(`used ${otherTools} ${otherTools === 1 ? "tool" : "tools"}`);
    else if (thoughts > 0) parts.push(thoughts === 1 ? "thought" : `thought (${thoughts})`);
    else return stopped ? "Stopped" : "Worked";
  }

  const joined = parts.join(", ");
  const headline = joined.charAt(0).toUpperCase() + joined.slice(1);
  return stopped ? `Stopped · ${headline}` : headline;
}

/** Rolling live window: active step + most recent completed mutation or commentary (max 2 rows). */
export function rollingLiveSteps(steps: ActivityStep[]): ActivityStep[] {
  if (steps.length === 0) return [];
  const active =
    [...steps].reverse().find((step) => step.kind === "tool" && toolCallIsLive(step.call)) ??
    steps[steps.length - 1]!;
  const prior = steps.filter((step) => step.key !== active.key && !(step.kind === "tool" && toolCallIsLive(step.call)));
  const lastNotable = [...prior].reverse().find((step) => isMutationStep(step) || step.kind === "commentary");
  const out: ActivityStep[] = [];
  if (lastNotable) out.push(lastNotable);
  out.push(active);
  return out;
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
