import { ChevronRight } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { TraceIcon, TraceLine, TraceTitle } from "@/ui/trace";

import type { TurnHeader } from "./fold.logic";
import { formatDuration } from "./status.logic";

/**
 * The line under a message that says how its turn went, as t3code draws it: `Working for 12s` while the agent works,
 * counting up, and `Worked for 1m 3s ›` once it is done, a toggle for the steps and words the fold hides (with no
 * chevron when there is nothing to fold, and `Stopped after 12s` for a turn the user stopped). No spinner:
 * the count shimmers while it moves, as a running line does in shadcn's AI Elements.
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

/**
 * Stands where the turn's header will be, from the moment a message is sent until the host starts its turn: the
 * agent's CLI can take seconds to load, and the screen must not sit still meanwhile.
 */
export function StartingRow({ harness, name, starting }: { harness: Harness; name: string; starting: boolean }) {
  return (
    <div data-turn="starting" aria-live="polite" className="flex h-8 items-center border-b border-border/50 pb-2">
      <TraceLine status="running" className="gap-1.5">
        <HarnessLogo harness={harness} size={13} className="shrink-0 text-muted-foreground" />
        <TraceTitle>{starting ? `Starting ${name}…` : "Working…"}</TraceTitle>
      </TraceLine>
    </div>
  );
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
        className="flex h-8 items-center border-b border-border/50 pb-2 tabular-nums"
      >
        <TraceLine status="running">
          <TraceTitle>
            <WorkingLabel startedAt={header.startedAt} />
          </TraceTitle>
        </TraceLine>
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
        className="flex h-8 items-center border-b border-border/50 pb-2 tabular-nums"
      >
        <TraceLine>
          <TraceTitle>{label}</TraceTitle>
        </TraceLine>
      </div>
    );
  }
  return (
    <div data-turn="done" className="flex h-8 items-center border-b border-border/50 pb-2">
      <button
        type="button"
        aria-expanded={header.expanded}
        onClick={() => onToggle(header.foldKey)}
        className={cn(
          "group/turn -mx-1 flex h-7 cursor-pointer items-center rounded-md px-1 tabular-nums select-none",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        )}
      >
        <TraceLine className="gap-1">
          <TraceTitle>{label}</TraceTitle>
          <TraceIcon className={cn("transition-transform", header.expanded && "rotate-90")}>
            <ChevronRight />
          </TraceIcon>
        </TraceLine>
      </button>
    </div>
  );
});
