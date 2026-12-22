import { useMemo } from "react";

import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/ui/tooltip";

import { buildSessionList, placementTime, sessionStatus, showsUnreadDot, type SessionThread } from "./sessionList.logic";
import { StatusIndicator } from "./SessionRow";
import { useClock } from "./useClock";

const NOTHING_OPEN = { childrenOpen: {}, shelves: { snoozed: false, closed: false } };

/** Words that start too many titles alike to tell two sessions apart. */
const FILLER = new Set(["a", "an", "and", "the", "to", "of", "for", "in", "on", "with"]);

/** Two letters for a session: the starts of its first two telling words. */
function initials(title: string): string {
  const all = title.trim().split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  const telling = all.filter((word) => !FILLER.has(word.toLowerCase()));
  const words = telling.length > 0 ? telling : all;
  return words.slice(0, 2).map((word) => [...word.replace(/^[^\p{L}\p{N}]+/u, "")][0] ?? "").join("").toUpperCase();
}

function RailItem({ thread }: { thread: SessionThread }) {
  const selected = useSelection((state) => state.threadId === thread.id);
  const unread = useClock((now) => !selected && showsUnreadDot(thread, now));
  const quiet = !unread && ["idle", "stopped"].includes(sessionStatus(thread));
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={thread.title}
          aria-current={selected ? "true" : undefined}
          onClick={() => useSelection.getState().select(thread.id)}
          className={cn(
            "relative flex size-9 shrink-0 items-center justify-center rounded-lg text-[12px] font-medium outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
            selected ? "bg-row-active text-foreground" : "bg-card text-muted-foreground hover:bg-row-hover hover:text-foreground",
          )}
        >
          {initials(thread.title)}
          {quiet ? null : (
            <span className="absolute -right-1 -bottom-1 grid size-4 place-items-center rounded-full bg-background">
              <StatusIndicator thread={thread} unread={unread} />
            </span>
          )}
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
  const threads = useAppStore((state) => state.threads);
  const list = useMemo(() => Object.values(threads), [threads]);
  const placedAt = useClock((now) => placementTime(list, now));
  const rows = useMemo(() => buildSessionList(list, placedAt, NOTHING_OPEN), [list, placedAt]);
  return (
    <TooltipProvider delayDuration={150}>
      <nav aria-label="Sessions" className="scroll-thin flex w-[52px] shrink-0 flex-col items-center gap-2 overflow-y-auto px-2 py-1">
        {rows.flatMap((row) => (row.kind === "thread" && row.depth === 0 ? [<RailItem key={row.thread.id} thread={row.thread} />] : []))}
      </nav>
    </TooltipProvider>
  );
}
