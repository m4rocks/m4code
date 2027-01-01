import { Pin, Plus } from "lucide-react";
import { Fragment, memo, useMemo } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { useSelection } from "@/runtime/selection";
import { usePlatform } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";
import { cn } from "@/lib/utils";
import { ScrollArea } from "@/ui/scroll-area";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/ui/tooltip";

import { startNewSession } from "./newSession";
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
  const home = useSelection((state) => state.threadId === null);
  const threads = useAppStore((state) => state.threads);
  const list = useMemo(() => Object.values(threads), [threads]);
  const activeParents = useMemo(() => activeSubagentParents(threads), [threads]);
  const placedAt = useClock((now) => placementTime(list, now));
  const live = useMemo(() => buildSessionList(list, placedAt).live, [list, placedAt]);
  return (
    <TooltipProvider delayDuration={150}>
      {/* It reaches the window's top edge, where macOS keeps its window buttons. The scrollbar floats over the rows
          like the full list's, so the selected item still meets the sheet. The New session row is selected like a row
          and joins the sheet too, so it starts below the sheet's rounded top corner rather than beside the curve. */}
      <div
        role="navigation"
        aria-label="Sessions"
        className={cn("flex min-h-0 w-[112px] shrink-0 flex-col", mac && "mt-7")}
      >
        <div className={cn("shrink-0 px-1.5", mac ? "pt-2" : "pt-[calc(var(--panel-gap)+var(--sheet-radius))]")}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="New session"
                aria-current={home ? "page" : undefined}
                onClick={() => startNewSession(null)}
                className={cn(
                  "flex w-full shrink-0 items-center gap-1 rounded-lg px-1.5 py-1.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  home
                    ? "w-[calc(100%+var(--spacing)*1.5)] rounded-r-none bg-background text-foreground"
                    : "text-muted-foreground hover:bg-row-hover hover:text-foreground",
                )}
              >
                <Plus aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">New session</span>
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">New session</TooltipContent>
          </Tooltip>
        </div>
        <ScrollArea className="min-h-0 w-full flex-1" viewportClassName="px-1.5 pb-1">
          <div className="flex flex-col gap-1">
            {live.map((thread, index) => (
              <Fragment key={thread.id}>
                <PinnedGroupSeparator threads={live} index={index} className="mx-1.5" />
                <RailItem thread={thread} status={sessionStatus(thread, activeParents)} />
              </Fragment>
            ))}
          </div>
        </ScrollArea>
      </div>
    </TooltipProvider>
  );
}
