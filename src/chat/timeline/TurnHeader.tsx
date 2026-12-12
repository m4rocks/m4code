import { Square } from "lucide-react";
import { useEffect, useState } from "react";

import { HarnessLogo } from "@/components/HarnessLogo";
import type { Harness } from "@/protocol/Harness";

import { formatDuration } from "./status.logic";

function useElapsed(startedAt: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return undefined;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return startedAt === null ? null : Math.max(0, now - startedAt);
}

/**
 * Stands where the turn's Activity Block will be, from the moment a message is sent until the host starts its turn:
 * the agent's CLI can take seconds to load, and the screen must not sit still meanwhile.
 *
 * Uses the exact same row height, padding, and text styling as `ActivityBlock`'s live header (and no bottom rule),
 * so handing off to the live block at the same virtualizer key never jumps.
 */
export function StartingRow({ harness, name, starting }: { harness: Harness; name: string; starting: boolean }) {
  return (
    <div
      data-turn="starting"
      aria-live="polite"
      className="flex min-h-8 items-center gap-2 py-1 text-[13.5px] text-muted-foreground"
    >
      <span className="-ml-1 flex min-w-0 items-center gap-2 px-1.5 py-1">
        <HarnessLogo harness={harness} size={13} className="shrink-0 text-muted-foreground" />
        <span className="truncate shimmer text-foreground/90 motion-reduce:shimmer-none">
          {starting ? `Starting ${name}…` : "Working…"}
        </span>
      </span>
    </div>
  );
}

/**
 * Sits below trailing agent text (or a subagent card) while the turn is still running — e.g. when the model announced
 * a background check and is waiting for it to finish. Uses the same live header geometry as `ActivityBlock`.
 */
export function WaitingRow({
  startedAt,
  label,
  onStop,
}: {
  startedAt: number | null;
  label: string;
  onStop?: () => void;
}) {
  const elapsed = useElapsed(startedAt);
  return (
    <div
      data-turn="waiting"
      aria-live="polite"
      className="flex min-h-8 items-center gap-2 py-1 text-[13.5px] text-muted-foreground"
    >
      <span className="-ml-1 flex min-w-0 items-center gap-2 px-1.5 py-1">
        <span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden>
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-foreground/40 motion-reduce:hidden" />
          <span className="relative inline-flex size-1.5 rounded-full bg-foreground/80" />
        </span>
        <span className="truncate shimmer text-foreground/90 motion-reduce:shimmer-none">{label}</span>
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-2 text-[12px] text-subtle-foreground tabular-nums">
        {elapsed !== null ? <span>{formatDuration(elapsed)}</span> : null}
        {onStop ? (
          <button
            type="button"
            onClick={onStop}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-panel-border bg-card px-2 text-[12px] text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive-subtle hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Square className="size-2.5 fill-current" aria-hidden />
            Stop
          </button>
        ) : null}
      </span>
    </div>
  );
}
