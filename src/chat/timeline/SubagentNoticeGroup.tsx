import { ChevronDown, ChevronRight } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { HarnessLogo } from "@/components/HarnessLogo";
import { harnessColorClass } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { Entry } from "@/protocol/Entry";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useModelName } from "@/runtime/modelName";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import type { SubagentPhase } from "@/subagent/subagent.logic";
import { Collapsible, CollapsibleContent } from "@/ui/collapsible";

import { useFollowThread } from "../actions";
import { LiveElapsed } from "../parts";
import type { SubagentGroupData } from "./fold.logic";
import { formatDuration } from "./status.logic";
import {
  phaseLabel,
  resolveSubagentNotices,
  summarizeSubagentGroup,
  type ResolvedSubagentNotice,
} from "./subagentNotice.logic";
import { MessageTimestamp } from "./TimelineRows";

/**
 * Renders one subagent notice or a collapsible stack of consecutive subagent notices in the chat timeline.
 * Matches m4code's quiet dark/light token palette and left trace rail while giving each subagent live status,
 * harness mark, step/report preview, timestamp, and one-click inspection in the split pane.
 */

const EMPTY_ENTRIES: Entry[] = [];

const PHASES: Record<SubagentPhase, { dot: string; text: string }> = {
  running: { dot: "bg-info animate-pulse", text: "text-info" },
  waiting: { dot: "bg-info", text: "text-info" },
  limited: { dot: "bg-warning", text: "text-warning" },
  done: { dot: "bg-success", text: "text-subtle-foreground" },
  failed: { dot: "bg-destructive", text: "text-destructive" },
  stopped: { dot: "bg-subtle-foreground/60", text: "text-subtle-foreground" },
};

function HarnessMarkStack({ items }: { items: ReadonlyArray<ResolvedSubagentNotice> }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {items.slice(0, 3).map((item) => (
        <HarnessLogo key={item.key} harness={item.harness} size={16} className={harnessColorClass(item.harness)} />
      ))}
      {items.length > 3 ? (
        <span aria-hidden className="pl-0.5 text-xs font-medium tabular-nums text-subtle-foreground">
          {`+${items.length - 3}`}
        </span>
      ) : null}
    </span>
  );
}

/** One subagent: `standalone` when it is a card of its own rather than a line of the group's. */
function SubagentItemRow({ item, standalone = false }: { item: ResolvedSubagentNotice; standalone?: boolean }) {
  const { threadId } = item;
  const active = useShellLayout(
    ({ split }) => threadId !== null && split?.kind === "subagent" && split.threadId === threadId && (split.toolCallId ?? null) === null,
  );
  // A scout is a hidden side session: nothing to open. Its thread is held while it works, so its card can show the step
  // it is on like any subagent's.
  const opens = !item.scout && threadId !== null;
  useFollowThread(item.scout && item.phase === "running" ? threadId : null);
  const modelName = useModelName(threadId, item.harness, item.model);
  const label = phaseLabel(item.phase, item.action, item.timedOut);

  const content = (
    <>
      <span aria-hidden className="relative inline-flex size-5 shrink-0 items-center justify-center">
        <HarnessLogo harness={item.harness} className={harnessColorClass(item.harness)} />
        <span className={cn("absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-background", PHASES[item.phase].dot)} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="min-w-0 truncate text-sm font-medium leading-[1.35] text-foreground">
          {item.title}
          {item.action === "resumed" || item.action === "messaged" ? (
            <span className="ml-2 text-xs font-normal text-subtle-foreground">{item.action}</span>
          ) : null}
        </span>
        <span
          className={cn(
            "min-w-0 truncate text-xs leading-[1.35]",
            item.phase === "running" ? "text-muted-foreground shimmer" : "text-subtle-foreground",
          )}
        >
          {/* The model first: what it is doing can be cut short, which model is doing it cannot. */}
          {modelName === null ? item.subtitle : `${modelName} · ${item.subtitle}`}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2.5 pl-2">
        <span className={cn("text-xs", PHASES[item.phase].text)}>{label}</span>
        <MessageTimestamp timestamp={item.timestamp} className="hidden sm:inline" />
        {opens ? (
          <ChevronRight
            aria-hidden
            className="size-3.5 shrink-0 text-subtle-foreground/80 transition-transform group-hover/subrow:translate-x-0.5 group-hover/subrow:text-foreground"
          />
        ) : null}
      </span>
    </>
  );

  const rowClass = cn(
    "group/subrow flex w-full min-w-0 items-center gap-3 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
    standalone ? "px-3 py-2" : "rounded-md px-1.5 py-1.5",
    opens && "cursor-pointer hover:bg-row-hover/70",
    active && "bg-row-active/80",
  );

  const row = opens ? (
    <button
      type="button"
      onClick={() => useShellLayout.getState().toggleSplit({ kind: "subagent", threadId, toolCallId: null })}
      aria-label={`Inspect subagent ${item.title}`}
      className={rowClass}
    >
      {content}
    </button>
  ) : (
    <div className={rowClass}>{content}</div>
  );
  if (!standalone) return row;
  return (
    <div
      role="note"
      data-subagent-notice="single"
      className={cn("overflow-hidden rounded-[var(--panel-radius)] bg-card transition-colors", active && "bg-row-active")}
    >
      {row}
    </div>
  );
}

export const SubagentNoticeGroup = memo(function SubagentNoticeGroup({
  threadId,
  group,
  forceOpen = false,
}: {
  threadId: string;
  group: SubagentGroupData;
  /** Force expanded while Find in Session is searching. */
  forceOpen?: boolean;
}) {
  // Only the threads this group's notices can resolve to: the session itself, its own subagents, and any thread a
  // notice names. A stream in an unrelated session then leaves this group's record untouched.
  const threads = useAppStore(
    useShallow((state) => {
      const scoped: Record<string, ThreadSummary> = {};
      const own = state.threads[threadId];
      if (own !== undefined) scoped[own.id] = own;
      for (const thread of Object.values(state.threads)) {
        if (thread.parentId === threadId) scoped[thread.id] = thread;
      }
      for (const notice of group.notices) {
        const named = notice.threadId ? state.threads[notice.threadId] : undefined;
        if (named !== undefined) scoped[named.id] = named;
      }
      return scoped;
    }),
  );
  const details = useAppStore(
    useShallow((state) => {
      const scoped: typeof state.details = {};
      if (state.details[threadId] !== undefined) scoped[threadId] = state.details[threadId];
      for (const thread of Object.values(state.threads)) {
        if (thread.parentId === threadId && state.details[thread.id] !== undefined) {
          scoped[thread.id] = state.details[thread.id];
        }
      }
      return scoped;
    }),
  );
  const parentEntries = details[threadId]?.entries ?? EMPTY_ENTRIES;
  const [expanded, setExpanded] = useState(true);

  const items = useMemo(
    () => resolveSubagentNotices(group.notices, threadId, parentEntries, threads, details),
    [group.notices, threadId, parentEntries, threads, details],
  );

  const summary = useMemo(() => summarizeSubagentGroup(items), [items]);
  const isOpen = forceOpen || expanded;

  if (items.length === 1) return <SubagentItemRow item={items[0]!} standalone />;

  return (
    <Collapsible
      open={isOpen}
      role="note"
      data-subagent-notice="group"
      className="overflow-hidden rounded-[var(--panel-radius)] bg-card transition-colors"
    >
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setExpanded((prev) => !prev)}
        className="group/subhdr flex w-full min-w-0 cursor-pointer items-center gap-3 px-3 py-2 text-left outline-none transition-colors hover:bg-row-hover/70 focus-visible:ring-1 focus-visible:ring-ring"
      >
        <HarnessMarkStack items={items} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="min-w-0 truncate text-sm font-medium leading-[1.3] text-foreground">
            {summary.heading}
          </span>
          <span className={cn("min-w-0 truncate text-xs leading-[1.3]", PHASES[summary.tone].text)}>
            {summary.breakdown}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-subtle-foreground">
          {summary.tone === "running" && summary.startedAt !== null ? (
            <LiveElapsed startedAt={summary.startedAt} />
          ) : summary.durationMs !== null ? (
            <span>{formatDuration(summary.durationMs)}</span>
          ) : null}
          <ChevronDown
            aria-hidden
            className={cn(
              "size-3.5 text-subtle-foreground transition-transform duration-150 group-hover/subhdr:text-foreground",
              !isOpen && "-rotate-90",
            )}
          />
        </span>
      </button>

      <CollapsibleContent
        // A forced-open group is a snapshot for Find in Session: remount it so it appears at full height at once.
        key={forceOpen ? "forced" : "toggle"}
        className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up"
      >
        <div className="px-1.5 py-1.5">
          <div className="ml-3 flex flex-col gap-0.5 border-l border-border/60 pl-2.5">
            {items.map((item) => (
              <SubagentItemRow key={item.key} item={item} />
            ))}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
});
