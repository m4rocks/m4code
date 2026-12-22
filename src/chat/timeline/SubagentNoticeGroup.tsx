import { ChevronDown, ChevronRight } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { harnessColorClass } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { Entry } from "@/protocol/Entry";
import type { Harness } from "@/protocol/Harness";
import { loadThread, releaseThread } from "@/runtime/details";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";
import type { SubagentPhase } from "@/subagent/subagent.logic";

import type { SubagentGroupData } from "./fold.logic";
import { formatDuration } from "./status.logic";
import {
  phaseLabel,
  resolveSubagentNotices,
  summarizeSubagentGroup,
  type ResolvedSubagentNotice,
} from "./subagentNotice.logic";
import { formatMessageTimestamp } from "./TimelineRows";

/**
 * Renders one subagent notice or a collapsible stack of consecutive subagent notices in the chat timeline.
 * Matches m4code's quiet dark/light token palette and left trace rail while giving each subagent live status,
 * harness mark, step/report preview, timestamp, and one-click inspection in the split pane.
 */

const EMPTY_ENTRIES: Entry[] = [];

function statusDotClass(phase: SubagentPhase): string {
  switch (phase) {
    case "running":
      return "bg-info animate-pulse";
    case "waiting":
    case "limited":
      return "bg-warning";
    case "done":
      return "bg-success";
    case "failed":
      return "bg-destructive";
    case "stopped":
      return "bg-subtle-foreground/60";
  }
}

function statusTextClass(phase: SubagentPhase): string {
  switch (phase) {
    case "running":
      return "text-info";
    case "waiting":
    case "limited":
      return "text-warning";
    case "failed":
      return "text-destructive";
    case "done":
    case "stopped":
      return "text-subtle-foreground";
  }
}

function breakdownToneClass(tone: "running" | "waiting" | "failed" | "done"): string {
  switch (tone) {
    case "running":
      return "text-info";
    case "waiting":
      return "text-warning";
    case "failed":
      return "text-destructive";
    case "done":
      return "text-subtle-foreground";
  }
}

function HarnessMark({
  harness,
  phase,
  size = 16,
}: {
  harness: Harness;
  phase?: SubagentPhase;
  size?: number;
}) {
  return (
    <span aria-hidden className="relative inline-flex size-5 shrink-0 items-center justify-center">
      <HarnessLogo harness={harness} size={size} className={harnessColorClass(harness)} />
      {phase !== undefined ? (
        <span
          className={cn(
            "absolute -top-0.5 -right-0.5 size-[7px] rounded-full ring-2 ring-background",
            statusDotClass(phase),
          )}
        />
      ) : null}
    </span>
  );
}

function HarnessMarkStack({ items }: { items: ReadonlyArray<ResolvedSubagentNotice> }) {
  const visible = items.slice(0, 3);
  const overflow = items.length - visible.length;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {visible.map((item) => (
        <HarnessLogo
          key={item.key}
          harness={item.harness}
          size={15}
          className={harnessColorClass(item.harness)}
        />
      ))}
      {overflow > 0 ? (
        <span aria-hidden className="pl-0.5 text-[12px] font-medium tabular-nums text-subtle-foreground">
          {`+${overflow}`}
        </span>
      ) : null}
    </span>
  );
}

function LiveElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return <>{formatDuration(Math.max(0, now - startedAt))}</>;
}

/** Loads a scout's thread while it works, so its card can show the step it is on like any subagent's. */
function useFollowThread(threadId: string | null, wanted: boolean) {
  const selected = useSelection((s) => s.threadId === threadId);
  const follow = wanted && threadId !== null && !selected;
  useEffect(() => {
    if (!follow) return;
    void loadThread(threadId);
    return () => {
      if (useSelection.getState().threadId !== threadId) releaseThread(threadId);
    };
  }, [follow, threadId]);
}

function SubagentItemRow({
  item,
  active,
  standalone = false,
  onOpen: open,
}: {
  item: ResolvedSubagentNotice;
  active: boolean;
  standalone?: boolean;
  onOpen?: () => void;
}) {
  // A scout is a hidden side session: nothing to open.
  const onOpen = item.scout ? undefined : open;
  useFollowThread(item.threadId, item.scout && item.phase === "running");
  // The picker's name for the model ("Claude Haiku 4.5"), not its id; the id is what shows for one the host no longer lists.
  const modelName = useAppStore((state) =>
    item.model === null
      ? null
      : (state.harnesses.find((info) => info.harness === item.harness)?.models.find((model) => model.id === item.model)
          ?.name ?? item.model),
  );
  const formattedTime =
    item.timestamp !== null && Number.isFinite(item.timestamp) && item.timestamp > 0
      ? formatMessageTimestamp(item.timestamp)
      : null;
  const label = phaseLabel(item.phase, item.action, item.timedOut);
  const running = item.phase === "running";

  const content = (
    <>
      <HarnessMark harness={item.harness} phase={item.phase} />
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="min-w-0 truncate text-[13.5px] font-medium leading-[1.35] text-foreground">
          {item.title}
          {item.scout && modelName !== null ? (
            <span className="ml-2 text-[12.5px] font-normal text-subtle-foreground">{modelName}</span>
          ) : null}
        </span>
        <span
          className={cn(
            "min-w-0 truncate text-[12.5px] leading-[1.35]",
            running ? "text-muted-foreground shimmer" : "text-subtle-foreground",
          )}
        >
          {item.subtitle}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2.5 pl-2">
        <span className={cn("text-[12.5px]", statusTextClass(item.phase))}>{label}</span>
        {formattedTime !== null ? (
          <time
            dateTime={formattedTime.iso}
            title={formattedTime.full}
            className="hidden select-none text-[12.5px] tabular-nums text-subtle-foreground/80 sm:inline"
          >
            {formattedTime.label}
          </time>
        ) : null}
        {onOpen !== undefined ? (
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
    standalone
      ? "px-3 py-2"
      : "rounded-md px-1.5 py-1.5",
    onOpen !== undefined && "cursor-pointer hover:bg-row-hover/70",
    active && "bg-row-active/80",
  );

  if (onOpen !== undefined) {
    return (
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Inspect subagent ${item.title}`}
        className={rowClass}
      >
        {content}
      </button>
    );
  }

  return <div className={rowClass}>{content}</div>;
}

export interface SubagentNoticeGroupProps {
  threadId: string;
  group: SubagentGroupData;
  /** Force expanded while Find in Session is searching. */
  forceOpen?: boolean;
}

export const SubagentNoticeGroup = memo(function SubagentNoticeGroup({
  threadId,
  group,
  forceOpen = false,
}: SubagentNoticeGroupProps) {
  const threads = useAppStore((state) => state.threads);
  const details = useAppStore((state) => state.details);
  const parentEntries = details[threadId]?.entries ?? EMPTY_ENTRIES;
  const split = useShellLayout((state) => state.split);
  const [expanded, setExpanded] = useState(true);

  const items = useMemo(
    () => resolveSubagentNotices(group.notices, threadId, parentEntries, threads, details),
    [group.notices, threadId, parentEntries, threads, details],
  );

  const summary = useMemo(() => summarizeSubagentGroup(items), [items]);
  const isOpen = forceOpen || expanded;

  if (items.length === 0) return null;

  if (items.length === 1) {
    const item = items[0]!;
    const active =
      item.threadId !== null &&
      split?.kind === "subagent" &&
      split.threadId === item.threadId &&
      (split.toolCallId ?? null) === null;
    return (
      <div
        role="note"
        data-subagent-notice="single"
        className={cn(
          "overflow-hidden rounded-[var(--panel-radius)] bg-card transition-colors",
          active && "bg-row-active",
        )}
      >
        <SubagentItemRow
          item={item}
          active={active}
          standalone
          onOpen={
            item.threadId !== null
              ? () => useShellLayout.getState().toggleSplit({ kind: "subagent", threadId: item.threadId!, toolCallId: null })
              : undefined
          }
        />
      </div>
    );
  }

  return (
    <div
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
          <span className="min-w-0 truncate text-[13.5px] font-medium leading-[1.3] text-foreground">
            {summary.heading}
          </span>
          {summary.breakdown.length > 0 ? (
            <span className={cn("min-w-0 truncate text-[12.5px] leading-[1.3]", breakdownToneClass(summary.tone))}>
              {summary.breakdown}
            </span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-[12.5px] tabular-nums text-subtle-foreground">
          {summary.anyRunning && summary.startedAt !== null ? (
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

      {isOpen ? (
        <div className="px-1.5 py-1.5">
          <div className="ml-[13px] flex flex-col gap-0.5 border-l border-border/60 pl-2.5">
            {items.map((item) => {
              const active =
                item.threadId !== null &&
                split?.kind === "subagent" &&
                split.threadId === item.threadId &&
                (split.toolCallId ?? null) === null;
              return (
                <SubagentItemRow
                  key={item.key}
                  item={item}
                  active={active}
                  onOpen={
                    item.threadId !== null
                      ? () =>
                          useShellLayout.getState().toggleSplit({
                            kind: "subagent",
                            threadId: item.threadId!,
                            toolCallId: null,
                          })
                      : undefined
                  }
                />
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
});
