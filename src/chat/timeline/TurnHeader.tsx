import { HarnessLogo } from "@/components/HarnessLogo";
import type { Harness } from "@/protocol/Harness";
import { Spinner } from "@/ui/spinner";
import { TraceIcon, TraceLine, TraceTitle } from "@/ui/trace";

/**
 * Stands where the turn's trace will be, from the moment a message is sent until the host starts its turn: the
 * agent's CLI can take seconds to load, and the screen must not sit still meanwhile. Uses the same `Working` line
 * and indented tail as `ActivityBlock`, so handing over to it at the same virtualizer key never jumps.
 */
export function StartingRow({ harness, name, starting }: { harness: Harness; name: string; starting: boolean }) {
  return (
    <div data-turn="starting" aria-live="polite" className="py-1">
      <div className="flex min-h-7 min-w-0 items-center gap-2">
        <div className="flex min-w-0">
          <TraceLine status="running">
            <TraceIcon>
              <Spinner className="size-3.5" />
            </TraceIcon>
            <TraceTitle>Working</TraceTitle>
          </TraceLine>
        </div>
      </div>
      {starting ? (
        <div className="mt-0.5 ml-[calc(--spacing(2)-1px)] border-l pl-4">
          <div className="flex h-6 min-w-0 items-center gap-2 text-[13px] text-muted-foreground">
            <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-subtle-foreground [&_svg]:size-3.5">
              <HarnessLogo harness={harness} size={14} />
            </span>
            <span className="min-w-0 truncate shimmer">{`Starting ${name}`}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
