import { CheckCircle2, ChevronDown, Circle, CircleStop, CircleX, type LucideIcon, Users } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { WORKING_MARK } from "@/components/workingMark";
import { cn } from "@/lib/utils";
import type { PlanItem } from "@/protocol/PlanItem";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";
import { isSubagentActive, subagentPhaseOfStatus } from "@/subagent/subagent.logic";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { Reveal } from "@/ui/reveal";

import { COLUMN, GUTTER } from "../column";

const WORKING = cn("text-info", WORKING_MARK.motion);
const STEP_STYLES = new Map<string, { Icon: LucideIcon; label: string; mark: string }>([
  ["completed", { Icon: CheckCircle2, label: "Completed", mark: "text-success" }],
  ["in_progress", { Icon: WORKING_MARK.icon, label: "In progress", mark: WORKING }],
  ["failed", { Icon: CircleX, label: "Failed", mark: "text-destructive" }],
  ["stopped", { Icon: CircleStop, label: "Stopped", mark: "" }],
]);
const PENDING = { Icon: Circle, label: "Pending", mark: "text-subtle-foreground/60" };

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

export function SessionProgress({ threadId, state }: { threadId: string; state: ThreadState | null }) {
  // Only this session's own subagent tree feeds the dock, so a stream in an unrelated session does not redraw it.
  // Every ancestor `activeWorkers` walks up from a worker is itself a descendant, so the scoped record answers all its lookups.
  const threads = useAppStore(
    useShallow((store) => {
      const byParent = new Map<string, ThreadSummary[]>();
      for (const thread of Object.values(store.threads)) {
        if (thread.parentId === null) continue;
        const siblings = byParent.get(thread.parentId);
        if (siblings === undefined) byParent.set(thread.parentId, [thread]);
        else siblings.push(thread);
      }
      const scoped: Record<string, ThreadSummary> = {};
      const queue = [threadId];
      for (let at = 0; at < queue.length; at += 1) {
        for (const child of byParent.get(queue[at]!) ?? []) {
          if (scoped[child.id] !== undefined) continue;
          scoped[child.id] = child;
          queue.push(child.id);
        }
      }
      return scoped;
    }),
  );
  const agents = useMemo(() => activeWorkers(threadId, threads), [threadId, threads]);
  // The host keeps the last plan while workers finish. Starting a session alone doesn't make that plan live again.
  const listed = state?.plan.filter((item) => item.text.trim()) ?? [];
  // Only the agent's own checklist shows, and only once it has started a step.
  const plan = listed.some((item) => STEP_STYLES.has(item.status)) ? listed : [];
  // ChatView keeps this mounted for the whole session, so the dock comes and goes through the Reveal: it grows in
  // when there is work to show and closes over itself when there is not. What a session opens with is simply there.
  const shown = agents.length > 0 || (state?.turnStartedAt != null && plan.length > 0);
  return <Reveal>{shown ? <ProgressDock plan={plan} agents={agents} /> : null}</Reveal>;
}

export function ProgressDock({ plan, agents }: {
  plan: PlanItem[];
  agents: ThreadSummary[];
}) {
  const [open, setOpen] = useState(false);
  const done = plan.filter((item) => item.status === "completed").length;
  const started = plan.findIndex((item) => item.status === "in_progress");
  const at = started >= 0 ? started : plan.findIndex((item) => item.status !== "completed");
  const workers = agents.length === 1 ? "1 subagent" : `${agents.length} subagents`;
  const finished = at < 0 && agents.length === 0;
  const Mark = finished ? CheckCircle2 : WORKING_MARK.icon;
  // The header swaps between the current step and "Progress". The new text fades in where the old one stood and
  // settles once its fade has played; the text a session opens with is simply there.
  const header = open ? "Progress" : (plan[at]?.text ?? agents[0]?.title ?? "Plan complete");
  const [settled, setSettled] = useState(header);
  const swapped = settled !== header;

  return (
    <div className={cn("shrink-0 pb-1.5", GUTTER)}>
      <Collapsible open={open} onOpenChange={setOpen} className={cn("overflow-hidden rounded-xl border border-border/60 bg-card text-2sm", COLUMN)}>
        <CollapsibleTrigger className="group relative flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 px-3 text-left hover:bg-row-hover/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
          <Mark aria-hidden className={cn("size-4 shrink-0", finished ? "text-success" : WORKING)} />
          <span
            key={header}
            onAnimationEnd={() => setSettled(header)}
            className={cn("min-w-0 flex-1 truncate font-medium", swapped && "motion-safe:animate-in motion-safe:fade-in")}
          >
            {header}
          </span>
          {agents.length > 0 && <span className="shrink-0 text-xs text-muted-foreground">{workers}</span>}
          {plan.length > 0 && (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums" aria-label={`${done} of ${plan.length} tasks complete`}>{done}/{plan.length}</span>
          )}
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
          {plan.length > 0 && (
            <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-border/50">
              <span
                className={cn("block h-full w-full origin-left transition-transform duration-300", finished ? "bg-success" : "bg-info")}
                style={{ transform: `scaleX(${done / plan.length})` }}
              />
            </span>
          )}
        </CollapsibleTrigger>
        <CollapsibleContent className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up">
          <Steps plan={plan} at={at} agents={agents} />
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/** The whole list, opened at the step being worked on and kept there as the work moves on. */
function Steps({ plan, at, agents }: { plan: PlanItem[]; at: number; agents: ThreadSummary[] }) {
  const list = useRef<HTMLUListElement>(null);
  // Off while the reader has scrolled the current step out of view: they are reading elsewhere.
  const following = useRef(true);
  const centered = useRef<number | null>(null);
  const current = () => {
    const box = list.current;
    const row = box?.children[at];
    if (!box || !(row instanceof HTMLElement)) return null;
    const above = row.offsetTop - box.scrollTop;
    const below = box.scrollTop + box.clientHeight - row.offsetTop - row.offsetHeight;
    return { box, row, visible: above > -row.offsetHeight && below > -row.offsetHeight, whole: above >= 0 && below >= 0 };
  };
  const center = useEffectEvent(() => {
    const now = current();
    // A step already in view stays put, so an update never undoes a small scroll.
    if (!now || !following.current || (now.whole && centered.current === at)) return;
    centered.current = at;
    now.box.scrollTop = now.row.offsetTop - (now.box.clientHeight - now.row.offsetHeight) / 2;
  });
  useLayoutEffect(() => center(), [plan, at]);
  // A narrower window wraps the steps above and pushes the current one down.
  useEffect(() => {
    const observer = new ResizeObserver(() => center());
    if (list.current) observer.observe(list.current);
    return () => observer.disconnect();
  }, []);

  const onScroll = () => {
    const now = current();
    if (now) following.current = now.visible;
  };

  return (
    <ul ref={list} onScroll={onScroll} aria-label="Session progress" className="scroll-thumb relative max-h-[min(28dvh,14rem)] overflow-y-auto overscroll-contain p-1.5">
      {plan.map(({ text, status }, index) => {
        const { Icon, label, mark } = STEP_STYLES.get(status) ?? PENDING;
        return (
          <li
            key={index}
            aria-current={status === "in_progress" ? "step" : undefined}
            className={cn("flex gap-2 rounded-md px-1.5 py-1 transition-colors", status === "in_progress" ? "bg-info/10 font-medium" : "text-muted-foreground")}
          >
            <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0 transition-colors", mark)} />
            <span className="min-w-0 wrap-anywhere">
              <span className={status === "failed" || status === "stopped" ? "font-medium" : "sr-only"}>{label} — </span>
              {text}
            </span>
          </li>
        );
      })}
      {agents.map((agent) => (
        <li key={agent.id} className="flex gap-2 px-1.5 py-1">
          <Users aria-hidden className="mt-0.5 size-4 shrink-0 text-info" />
          <span className="min-w-0 wrap-anywhere">{agent.title}</span>
        </li>
      ))}
    </ul>
  );
}
