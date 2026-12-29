import type { Entry } from "@/protocol/Entry";
import type { PlanItem } from "@/protocol/PlanItem";
import type { ThreadState } from "@/protocol/ThreadState";

import { thoughtPreview } from "../markdown/markdown.logic";
import { toolFailed } from "../timeline/activity.logic";
import { liveFrom } from "../timeline/fold.logic";
import { typedPart } from "../timeline/report.logic";
import { isHarnessStartCall, m4codeToolName, titleInCwd, toolCallIsLive } from "../timeline/timeline.logic";

/** Show observed work when a model hasn't supplied a plan. Never infer future steps or a task total. */
export function recentActivity(entries: Entry[], state: ThreadState, cwd: string | null): PlanItem[] {
  const from = liveFrom(entries, { running: true, spans: state.turns, turnStartedAt: state.turnStartedAt });
  const active: PlanItem[] = [];
  const recent: PlanItem[] = [];
  for (let i = entries.length - 1; i >= from; i--) {
    const entry = entries[i]!;
    if (!("Tool" in entry)) continue;
    const call = entry.Tool;
    const live = toolCallIsLive(call);
    if (!live && recent.length >= 5) continue;
    if (isHarnessStartCall(call) || call.child_thread_id || m4codeToolName(call) === "update_progress") continue;
    const text = titleInCwd(call, cwd);
    if (live) active.push({ text, status: "in_progress" });
    else if (toolFailed(call)) recent.push({ text, status: "failed" });
    else if (call.status === "Ended") recent.push({ text, status: "stopped" });
    else recent.push({ text, status: "completed" });
  }
  if (!active.length) {
    const start = entries[from];
    const objective = start && "User" in start ? thoughtPreview(typedPart(start.User) ?? start.User, 120) : "";
    const text = state.pending.length ? "Waiting for input" : objective || "Working…";
    active.push({ text, status: "in_progress" });
  }
  return [...active, ...recent];
}
