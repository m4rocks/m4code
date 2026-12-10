import { ChevronDown, ChevronRight } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { cn } from "@/lib/utils";

import type { TurnHeader } from "./fold.logic";
import { formatDuration } from "./status.logic";

/**
 * The line under a message that says how its turn went, as t3code draws it: `Working for 12s` while the agent works,
 * counting up, and `Worked for 1m 3s ›` once it is done, a toggle for the steps and words the fold hides (with no
 * chevron when there is nothing to fold, and `Stopped after 12s` for a turn the user stopped). No spinner:
 * the count moving is the sign of life.
 */

/** Seconds since `startedAt`, ticking once a second while the turn runs. */
function useElapsed(startedAt: number | null, live: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live || startedAt === null) return undefined;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [live, startedAt]);
  return startedAt === null ? null : Math.max(0, now - startedAt);
}

function WorkingLabel({ startedAt }: { startedAt: number | null }) {
  const elapsed = useElapsed(startedAt, true);
  return <>{elapsed === null ? "Working…" : `Working for ${formatDuration(elapsed)}`}</>;
}

export const TurnHeaderRow = memo(function TurnHeaderRow({
  header,
  onToggle,
}: {
  header: TurnHeader;
  onToggle: (foldKey: string) => void;
}) {
  if (header.working) {
    return (
      <div
        data-turn="working"
        aria-live="polite"
        className="flex h-6 items-center border-b border-border/70 pb-[6px] text-[14px] tabular-nums text-muted-foreground"
      >
        <WorkingLabel startedAt={header.startedAt} />
      </div>
    );
  }
  const label = header.stopped
    ? header.durationMs === null
      ? "Stopped"
      : `Stopped after ${formatDuration(header.durationMs)}`
    : header.durationMs === null
      ? "Worked"
      : `Worked for ${formatDuration(header.durationMs)}`;
  if (!header.collapsible) {
    // Nothing to fold: the line still says what the turn took.
    return (
      <div
        data-turn="done"
        className="flex h-6 items-center border-b border-border/70 pb-[6px] text-[14px] tabular-nums text-muted-foreground"
      >
        {label}
      </div>
    );
  }
  const Chevron = header.expanded ? ChevronDown : ChevronRight;
  return (
    <div data-turn="done" className="flex items-center border-b border-border/70 pb-[6px]">
      <button
        type="button"
        aria-expanded={header.expanded}
        onClick={() => onToggle(header.foldKey)}
        className={cn(
          "-mx-1 flex h-6 cursor-pointer items-center gap-1 rounded-md px-1 text-[14px] tabular-nums text-muted-foreground transition-colors select-none hover:text-foreground",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        )}
      >
        <span>{label}</span>
        <Chevron className="size-[15px]" aria-hidden />
      </button>
    </div>
  );
});
