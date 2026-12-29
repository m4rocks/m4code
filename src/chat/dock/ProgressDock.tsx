import { CheckCircle2, ChevronDown, Circle, CircleDot, CircleStop, CircleX, ListChecks, Users } from "lucide-react";
import { useMemo, useState } from "react";

import { cn } from "@/lib/utils";
import type { Entry } from "@/protocol/Entry";
import type { PlanItem } from "@/protocol/PlanItem";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";
import { isSubagentActive, subagentPhaseOfStatus } from "@/subagent/subagent.logic";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";

import { COLUMN, GUTTER } from "../column";
import { recentActivity } from "./progress.logic";

const STEP_STYLES = new Map([
  ["completed", { Icon: CheckCircle2, label: "Completed", color: "text-success" }],
  ["in_progress", { Icon: CircleDot, label: "In progress", color: "text-info" }],
  ["failed", { Icon: CircleX, label: "Failed", color: "text-destructive" }],
  ["stopped", { Icon: CircleStop, label: "Stopped", color: "" }],
]);
const PENDING = { Icon: Circle, label: "Pending", color: "" };

// An intermediate agent can finish while its own workers are still running.
function activeWorkers(threadId: string, threads: Record<string, ThreadSummary>) {
  return Object.values(threads).filter((worker) => {
    if (!worker.parentId || !isSubagentActive(subagentPhaseOfStatus(worker.status, worker.statusReason))) return false;
    const seen = new Set<string>();
    let node: ThreadSummary | undefined = worker;
    while (node && node.closedAt === null && !node.side && node.parentId && !seen.has(node.id)) {
      if (node.parentId === threadId) return true;
      seen.add(node.id);
      node = threads[node.parentId];
    }
    return false;
  });
}

export function SessionProgress({ threadId, state, entries }: { threadId: string; state: ThreadState | null; entries: Entry[] }) {
  const threads = useAppStore((store) => store.threads);
  const agents = useMemo(() => activeWorkers(threadId, threads), [threadId, threads]);
  // The host keeps the last plan while workers finish. Starting a session alone doesn't make that plan live again.
  const plan = state?.plan.filter((item) => item.text.trim()) ?? [];
  if (state?.turnStartedAt == null && !agents.length) return null;
  const activity = state?.turnStartedAt != null && !plan.length
    ? recentActivity(entries, state, threads[threadId]?.cwd ?? null)
    : undefined;
  return <ProgressDock plan={plan} agents={agents} activity={activity} />;
}

export function ProgressDock({ plan, agents, activity }: {
  plan: PlanItem[];
  agents: ThreadSummary[];
  activity?: PlanItem[];
}) {
  const [open, setOpen] = useState(false);
  const done = plan.filter((item) => item.status === "completed").length;
  const current = plan.find((item) => item.status === "in_progress") ?? plan.find((item) => item.status !== "completed");
  const workers = agents.length === 1 ? "1 subagent" : `${agents.length} subagents`;
  const summary = current?.text ?? agents[0]?.title ?? (activity ? `Now · ${activity[0]?.text}` : "Plan complete");
  const heading = activity ? "Recent activity" : "Progress";

  return (
    <div className={cn("shrink-0 pb-1.5", GUTTER)}>
      <Collapsible open={open} onOpenChange={setOpen} className={cn("overflow-hidden rounded-xl border border-border/60 bg-card text-2sm", COLUMN)}>
        <CollapsibleTrigger className="group flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 px-3 text-left hover:bg-row-hover/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
          <ListChecks className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          {plan.length > 0 && (
            <span className="shrink-0 font-medium tabular-nums" aria-label={`${done} of ${plan.length} tasks complete`}>{done}/{plan.length}</span>
          )}
          <span className="min-w-0 flex-1 truncate">{open ? heading : summary}</span>
          {agents.length > 0 && <span className="shrink-0 text-xs text-muted-foreground">{workers}</span>}
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground group-data-[state=open]:rotate-180" />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul aria-label="Session progress" className="scroll-thumb max-h-[min(22dvh,12rem)] overflow-y-auto overscroll-contain border-t border-border/50 py-1">
            {(activity ?? plan).map(({ text, status }, index) => {
              const { Icon, label, color } = STEP_STYLES.get(status) ?? PENDING;
              return (
                <li key={index} className={cn("flex gap-2 px-3 py-1", status !== "in_progress" && "text-muted-foreground")}>
                  <Icon aria-hidden className={cn("mt-0.5 size-3.5 shrink-0", color)} />
                  <span className="min-w-0 wrap-anywhere">
                    <span className={status === "failed" || status === "stopped" ? "font-medium" : "sr-only"}>{label} — </span>
                    {text}
                  </span>
                </li>
              );
            })}
            {agents.map((agent) => (
              <li key={agent.id} className="flex gap-2 px-3 py-1">
                <Users aria-hidden className="mt-0.5 size-3.5 shrink-0 text-info" />
                <span className="min-w-0 wrap-anywhere">
                  {agent.title}
                  {agent.currentStep && <span className="text-muted-foreground"> · {agent.currentStep}</span>}
                </span>
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
