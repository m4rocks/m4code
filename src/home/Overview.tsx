import { CircleAlert, CircleCheck, CircleDotDashed, Clock, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, type ReactNode } from "react";

import { PendingRequestCard } from "@/chat/dock/PendingRequests";
import { HarnessLogo } from "@/components/HarnessLogo";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { loadThread } from "@/runtime/details";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { relativeTime, wakeTimeLabel } from "@/sessions/sessionList.logic";

import { overview } from "./overview.logic";

/** A session's name and where it runs, which open it. */
function Heading({ thread, icon: Icon, iconClass, aside }: { thread: ThreadSummary; icon?: LucideIcon; iconClass?: string; aside: ReactNode }) {
  const project = useAppStore((state) => state.projects.find((candidate) => candidate.id === thread.projectId)?.name);
  return (
    <button
      type="button"
      onClick={() => useSelection.getState().select(thread.id)}
      className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-3 py-2 text-left text-[14px] outline-none transition-colors hover:bg-row-hover focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
    >
      {Icon === undefined ? null : <Icon aria-hidden className={cn("size-[15px] shrink-0", iconClass)} />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-foreground">{thread.title}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
          <HarnessLogo harness={thread.harness} className="size-2.5 shrink-0" />
          <span className="truncate">{project}</span>
        </span>
      </span>
      <span className="shrink-0 text-[13px] text-muted-foreground tabular-nums">{aside}</span>
    </button>
  );
}

/** A session stopped until the user answers, with the request itself, so it can be answered from here. */
function Waiting({ thread }: { thread: ThreadSummary }) {
  const pending = useAppStore((state) => state.details[thread.id]?.state?.pending);
  const now = useNow();
  useEffect(() => void loadThread(thread.id), [thread.id, thread.currentStep]);
  return (
    <li className="overflow-hidden rounded-[var(--panel-radius)] bg-card">
      <Heading thread={thread} aside={relativeTime(thread.lastActivity, now).value} />
      {pending?.length ? (
        <div className="[&_[data-pending-request]]:rounded-none [&_[data-pending-request]]:border-b-0 [&_[data-pending-request]]:border-t">
          <PendingRequestCard threadId={thread.id} requests={pending} embedded />
        </div>
      ) : <p className="truncate px-3 pb-3 text-[13px] text-muted-foreground">{thread.currentStep ?? "Reading what it asks…"}</p>}
    </li>
  );
}

function Group({ title, tone, count, columns = false, children }: { title: string; tone?: string; count: number; columns?: boolean; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h2 className="flex items-baseline gap-2 px-1 text-[13px] font-medium text-muted-foreground">
        <span className={tone}>{title}</span>
        <span className="tabular-nums text-subtle-foreground">{count}</span>
      </h2>
      <ul className={columns ? "grid grid-cols-2 items-start gap-3 max-lg:grid-cols-1" : "flex flex-col gap-2"}>{children}</ul>
    </section>
  );
}

/**
 * Every open session by what it needs, under the box on the start screen: the ones that wait can be answered here, and
 * the rest say how far they are. Drawn only where there is room for it; a phone has the session list.
 */
export function Overview() {
  const threads = useAppStore((state) => state.threads);
  const now = useNow();
  const groups = useMemo(() => overview(Object.values(threads), now), [threads, now]);
  const rest = groups.working.length + groups.finished.length + groups.stopped.length;
  if (groups.waiting.length + rest === 0) return null;
  const row = (thread: ThreadSummary, icon: LucideIcon, iconClass: string, aside: ReactNode, line: string | null) => (
    <li key={thread.id} className="overflow-hidden rounded-[var(--panel-radius)] bg-card">
      <Heading thread={thread} icon={icon} iconClass={iconClass} aside={aside} />
      {line === null ? null : <p title={line} className="truncate px-3 pb-2.5 ps-[calc(15px+var(--spacing)*5.5)] text-[13px] text-muted-foreground">{line}</p>}
    </li>
  );
  return (
    <div className="hidden w-full flex-col gap-6 md:flex">
      <Group title="Needs you" tone="text-info" count={groups.waiting.length} columns={groups.waiting.length > 1}>
        {groups.waiting.map((thread) => <Waiting key={thread.id} thread={thread} />)}
      </Group>
      {rest > 0 && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] items-start gap-3">
          <Group title="Working" count={groups.working.length}>
            {groups.working.map((thread) => row(thread, CircleDotDashed, "animate-[spin_3s_linear_infinite] text-foreground", relativeTime(thread.lastActivity, now).value, thread.currentStep ?? "Starting…"))}
          </Group>
          <Group title="Ready to review" count={groups.finished.length}>
            {groups.finished.map((thread) => row(thread, CircleCheck, "text-success", relativeTime(thread.lastActivity, now).value, "Finished, not opened since"))}
          </Group>
          <Group title="Stopped" count={groups.stopped.length}>
            {groups.stopped.map((thread) => thread.status === "limited"
              ? row(thread, Clock, "text-warning", "At limit", thread.limitResetsAt === undefined ? thread.statusReason : `${thread.resumes ? "Carries on" : "Resets"} at ${wakeTimeLabel(thread.limitResetsAt, now)}`)
              : row(thread, CircleAlert, "text-destructive", "Failed", thread.statusReason))}
          </Group>
        </div>
      )}
    </div>
  );
}
