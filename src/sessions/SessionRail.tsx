import { useMemo } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { useSelection } from "@/runtime/selection";
import { usePlatform } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/ui/tooltip";

import { buildSessionList, placementTime, showsUnreadDot, type SessionThread } from "./sessionList.logic";
import { StatusIndicator } from "./SessionRow";
import { useClock } from "./useClock";

const NOTHING_OPEN = { childrenOpen: {}, shelves: { snoozed: false, closed: false } };

function RailItem({ thread }: { thread: SessionThread }) {
  const selected = useSelection((state) => state.threadId === thread.id);
  const unread = useClock((now) => !selected && showsUnreadDot(thread, now));
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={thread.title}
          aria-current={selected ? "true" : undefined}
          onClick={() => useSelection.getState().select(thread.id)}
          className={cn(
            "flex w-full shrink-0 flex-col gap-1 rounded-lg px-1.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
            selected ? "w-[calc(100%+var(--spacing)*1.5)] rounded-r-none bg-background" : "hover:bg-row-hover",
          )}
        >
          <span className="flex items-center gap-1.5">
            <HarnessLogo harness={thread.harness} className="size-3" />
            <StatusIndicator thread={thread} />
          </span>
          <span className={cn("line-clamp-3 text-[12.5px] leading-[1.3] wrap-anywhere", selected ? "text-foreground" : unread ? "font-semibold text-foreground" : "text-muted-foreground")}>{thread.title}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-72">
        <span className="block font-medium">{thread.title}</span>
        {thread.currentStep && <span className="block opacity-80">{thread.currentStep}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

/** The session list at its narrowest, while a wide pane has its room: which sessions there are, and how each is doing. */
export function SessionRail() {
  const mac = usePlatform()?.platformName === "macos";
  const threads = useAppStore((state) => state.threads);
  const list = useMemo(() => Object.values(threads), [threads]);
  const placedAt = useClock((now) => placementTime(list, now));
  const rows = useMemo(() => buildSessionList(list, placedAt, NOTHING_OPEN), [list, placedAt]);
  return (
    <TooltipProvider delayDuration={150}>
      {/* It reaches the window's top edge, where macOS keeps its window buttons. */}
      <nav aria-label="Sessions" className={cn("scroll-thin flex w-[112px] shrink-0 flex-col gap-1 overflow-x-hidden overflow-y-auto px-1.5 pt-2 pb-1", mac && "mt-7")}>
        {rows.flatMap((row) => (row.kind === "thread" && row.depth === 0 ? [<RailItem key={row.thread.id} thread={row.thread} />] : []))}
      </nav>
    </TooltipProvider>
  );
}
