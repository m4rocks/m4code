import { titleInCwd } from "@/chat/timeline/timeline.logic";
import type { Entry } from "@/protocol/Entry";
import type { Harness } from "@/protocol/Harness";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ThreadDetails } from "@/runtime/store";

/**
 * Pure view-model helpers for subagents shown in the right sidebar and in the non-interactable subagent pane.
 */

export type SubagentPhase = "running" | "waiting" | "done" | "limited" | "failed" | "stopped";

export interface SubagentItem {
  key: string;
  /** Child thread id for an m4code subagent, or parent thread id when pointing at a native harness tool call. */
  threadId: string;
  /** Non-null only for a native harness subagent that lives as a single tool call inside the parent thread. */
  toolCallId: string | null;
  harness: Harness;
  title: string;
  phase: SubagentPhase;
  currentStep: string;
  model: string | null;
}

export function subagentPhaseOfStatus(status: ThreadStatus, statusReason?: string | null): SubagentPhase {
  switch (status) {
    case "starting":
    case "working":
      return "running";
    case "needsYou":
      return "waiting";
    case "failed":
      return "failed";
    case "limited":
      return "limited";
    case "idle":
      return "done";
    case "stopped":
      // `stopped` means no live agent process; without a stop reason it is a finished thread whose process stopped.
      return statusReason && statusReason.trim().length > 0 ? "stopped" : "done";
  }
}

/** True while a subagent is still working or waiting on input; every other phase settles under Done. */
export function isSubagentActive(phase: SubagentPhase): boolean {
  return phase === "running" || phase === "waiting";
}

/** Derives the live step label from loaded conversation entries when a subagent is running. */
export function liveStepFromEntries(entries: Entry[], cwd: string | null): string | null {
  let lastTool: string | null = null;
  let sawThought = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if ("User" in entry) break;
    if ("Tool" in entry) {
      const label = titleInCwd(entry.Tool, cwd);
      if (entry.Tool.status === "Pending" || entry.Tool.status === "Running") {
        return label;
      }
      if (lastTool === null) lastTool = label;
    } else if ("Thought" in entry && i === entries.length - 1) {
      sawThought = true;
    }
  }
  if (sawThought) return "Thinking…";
  return lastTool;
}

/** Human-readable current step or terminal state shown under a subagent's title in the right sidebar. */
export function subagentCurrentStep(thread: ThreadSummary, detail: ThreadDetails | undefined): string {
  const phase = subagentPhaseOfStatus(thread.status, thread.statusReason);
  if (phase === "running") {
    const fromEntries = detail ? liveStepFromEntries(detail.entries, thread.cwd) : null;
    if (fromEntries) return fromEntries;
    if (thread.currentStep) return thread.currentStep;
    return thread.status === "starting" ? "Starting…" : "Working…";
  }
  if (phase === "waiting") return "Waiting for input";
  if (phase === "limited") return thread.statusReason ?? "Usage limit reached";
  if (phase === "failed") return thread.statusReason ?? "Failed";
  if (phase === "done") return "Completed";
  return thread.statusReason?.trim() || "Stopped";
}

export function nativeToolPhase(call: ToolCall, parentWorking: boolean): SubagentPhase {
  switch (call.status) {
    case "Pending":
    case "Running":
      return parentWorking ? "running" : "stopped";
    case "Done":
      return "done";
    case "Failed":
      return "failed";
    case "Ended":
      return "stopped";
  }
}

function nativeToolStep(call: ToolCall, phase: SubagentPhase, cwd: string | null): string {
  if (phase === "running") return titleInCwd(call, cwd);
  if (phase === "failed") return "Failed";
  if (phase === "done") return "Completed";
  return "Stopped";
}

/** The sessions m4code started for `parentId`, oldest first. */
export function childThreads(parentId: string, threads: Record<string, ThreadSummary>): ThreadSummary[] {
  return Object.values(threads)
    .filter((thread) => thread.parentId === parentId && !thread.side)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/**
 * Collects every subagent belonging to `parentId`: first the child sessions m4code started (oldest first), then any
 * native harness subagent tool calls (`call.subagent !== null`) recorded in the parent's conversation.
 */
export function subagentsForThread(
  parentId: string | null,
  threads: Record<string, ThreadSummary>,
  details: Record<string, ThreadDetails>,
): SubagentItem[] {
  if (parentId === null) return [];
  const parent = threads[parentId];
  const items: SubagentItem[] = childThreads(parentId, threads).map((child) => ({
    key: `session:${child.id}`,
    threadId: child.id,
    toolCallId: null,
    harness: child.harness,
    title: child.title,
    phase: subagentPhaseOfStatus(child.status, child.statusReason),
    currentStep: subagentCurrentStep(child, details[child.id]),
    model: child.model,
  }));

  const parentEntries = details[parentId]?.entries ?? [];
  const parentWorking = parent?.status === "working" || parent?.status === "starting";
  for (const entry of parentEntries) {
    if (!("Tool" in entry) || entry.Tool.subagent === null) continue;
    const call = entry.Tool;
    // Projected native subagents already appear above as real child threads (`child_thread_id`).
    if (call.child_thread_id) continue;
    const phase = nativeToolPhase(call, parentWorking);
    const title = call.title.trim().length > 0 ? titleInCwd(call, parent?.cwd ?? null) : (call.subagent ?? "Subagent");
    items.push({
      key: `native:${call.id}`,
      threadId: parentId,
      toolCallId: call.id,
      harness: parent?.harness ?? "claude",
      title,
      phase,
      currentStep: nativeToolStep(call, phase, parent?.cwd ?? null),
      model: null,
    });
  }

  return items;
}
