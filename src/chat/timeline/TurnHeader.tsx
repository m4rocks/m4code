import { HarnessLogo } from "@/components/HarnessLogo";
import type { Harness } from "@/protocol/Harness";
import { TraceIcon, TraceLine, TraceTitle } from "@/ui/trace";

/**
 * Stands where the turn's trace will be, from the moment a message is sent until the host starts its turn: the
 * agent's CLI can take seconds to load, and the screen must not sit still meanwhile. The same line as the live trace
 * (`ActivityBlock`), so handing over to it at the same virtualizer key never jumps.
 */
export function StartingRow({ harness, name, starting }: { harness: Harness; name: string; starting: boolean }) {
  return (
    <div data-turn="starting" aria-live="polite" className="flex min-h-7 items-center py-1">
      <TraceLine status="running">
        <TraceIcon>
          <HarnessLogo harness={harness} size={14} />
        </TraceIcon>
        <TraceTitle>{starting ? `Starting ${name}` : "Working"}</TraceTitle>
      </TraceLine>
    </div>
  );
}
