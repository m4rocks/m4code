import { Pin } from "lucide-react";
import { Fragment, memo, useMemo } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { useSelection } from "@/runtime/selection";
import { usePlatform } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";
import { cn } from "@/lib/utils";
import { ScrollArea } from "@/ui/scroll-area";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/ui/tooltip";

import { PinnedGroupSeparator } from "./PinnedGroupSeparator";
import {
  activeSubagentParents,
  buildSessionList,
  placementTime,
  sessionStatus,
  showsUnreadDot,
  type SessionStatus,
  type SessionThread,
} from "./sessionList.logic";
import { StatusIndicator } from "./SessionRow";
import { useClock } from "./useClock";

const RailItem = memo(function RailItem({ thread, status }: { thread: SessionThread; status: SessionStatus }) {
  const selected = useSelection((state) => state.threadId === thread.id);
  const unread = useClock((now) => !selected && showsUnreadDot(thread, now, status));
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`${thread.title}${thread.pinnedAt !== null ? ", pinned" : ""}`}
          aria-current={selected ? "true" : undefined}
          onClick={() => useSelection.getState().select(thread.id)}
          className={cn(
            "flex w-full shrink-0 flex-col gap-1 rounded-lg px-1.5 py-1.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring",
            selected ? "w-[calc(100%+var(--spacing)*1.5)] rounded-r-none bg-background" : "hover:bg-row-hover",
          )}
        >
          <span className="flex items-center gap-1.5">
            <HarnessLogo harness={thread.harness} className="size-3" />
            <StatusIndicator thread={thread} status={status} open={selected} />
            {thread.pinnedAt !== null ? <Pin aria-hidden className="ml-auto size-3 shrink-0 text-subtle-foreground" /> : null}
          </span>
          <span className={cn("line-clamp-3 text-xs leading-[1.3] wrap-anywhere", selected ? "text-foreground" : unread ? "font-semibold text-foreground" : "text-muted-foreground")}>{thread.title}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-72">
        <span className="block font-medium">{thread.title}</span>
        {thread.currentStep && <span className="block opacity-80">{thread.currentStep}</span>}
      </TooltipContent>
    </Tooltip>
  );
});

/** The session list at its narrowest, while a wide pane has its room: which sessions there are, and how each is doing. */
export function SessionRail() {
  const mac = usePlatform()?.platformName === "macos";
  const threads = useAppStore((state) => state.threads);
  const list = useMemo(() => Object.values(threads), [threads]);
  const activeParents = useMemo(() => activeSubagentParents(threads), [threads]);
  const placedAt = useClock((now) => placementTime(list, now));
  const live = useMemo(() => buildSessionList(list, placedAt).live, [list, placedAt]);
  return (
    <TooltipProvider delayDuration={150}>
      {/* It reaches the window's top edge, where macOS keeps its window buttons. The scrollbar floats over the rows
          like the full list's, so the selected item still meets the sheet. */}
      <ScrollArea
        aria-label="Sessions"
        role="navigation"
        className={cn("w-[112px] shrink-0", mac && "mt-7")}
        viewportClassName="px-1.5 pt-2 pb-1"
      >
        <div className="flex flex-col gap-1">
          {live.map((thread, index) => (
            <Fragment key={thread.id}>
              <PinnedGroupSeparator threads={live} index={index} className="mx-1.5" />
              <RailItem thread={thread} status={sessionStatus(thread, activeParents)} />
            </Fragment>
          ))}
        </div>
      </ScrollArea>
    </TooltipProvider>
  );
}
