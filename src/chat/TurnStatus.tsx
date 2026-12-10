import { useEffect, useState } from "react";
import { Spinner } from "@/ui/spinner";

import { turnStatusLine, type TurnLine } from "./status.logic";

/**
 * The line under the conversation, ported from the old app's `turn_status`: `Working… 42s [Esc] to stop` while a
 * turn runs, `Worked for 42s` after it, and nothing between turns or while a handoff notice already says what is
 * happening. There is no spinner here and no button: the Esc keycap is the hint, and Esc itself stops the turn.
 */

interface Clock {
  /** The turn's state at the last render that saw it change. */
  busy: boolean;
  /** When the running turn started; kept after the turn ends so its cost can be worked out. */
  startedAt: number | null;
  /** What the last finished turn took, once a tick has seen it end. */
  lastTurnMs: number | null;
  /** The `turnStartedAt` the last render saw. The host clears it when a turn ends while `startedAt` keeps it, so the
   *  change test needs its own copy or it fires on every render. */
  seen: number | null;
}

/** How long the running turn has taken, and what the last finished one cost. */
export function useTurnClock(
  busy: boolean,
  turnStartedAt: number | null,
): { now: number; lastTurnMs: number | null } {
  const [now, setNow] = useState(() => Date.now());
  const [clock, setClock] = useState<Clock>({
    busy,
    startedAt: busy ? turnStartedAt : null,
    lastTurnMs: null,
    seen: turnStartedAt,
  });

  // A turn starts or ends between renders. A new turn forgets the last one's duration; a finished one keeps its own
  // start so the next tick can measure it (reading the clock during render is not something a component may do).
  if (clock.busy !== busy || clock.seen !== turnStartedAt) {
    setClock({
      busy,
      startedAt: turnStartedAt ?? clock.startedAt,
      lastTurnMs: busy ? null : clock.lastTurnMs,
      seen: turnStartedAt,
    });
  }

  useEffect(() => {
    const tick = () => {
      const at = Date.now();
      setNow(at);
      setClock((current) =>
        !current.busy && current.lastTurnMs === null && current.startedAt !== null
          ? { ...current, lastTurnMs: at - current.startedAt }
          : current,
      );
    };
    // While a turn runs the row counts seconds; just after one ends a faster tick measures what it cost, and then
    // the timer stops until the next turn. An idle thread that never ran a turn needs no timer at all.
    if (!busy && (clock.lastTurnMs !== null || clock.startedAt === null)) return undefined;
    const id = window.setInterval(tick, busy ? 1000 : 250);
    return () => window.clearInterval(id);
  }, [busy, clock.lastTurnMs, clock.startedAt]);

  return { now, lastTurnMs: clock.lastTurnMs };
}

export function TurnStatusRow({ line, onStop }: { line: TurnLine; onStop?: () => void }) {
  void onStop;
  if (line === null) return null;
  if (line.kind === "done") {
    return (
      <div
        data-turn="done"
        className="px-[2px] py-[3px] text-[12px] leading-[1.4] text-subtle-foreground"
      >
        {line.label}
      </div>
    );
  }
  return (
    <div
      data-turn="working"
      aria-live="polite"
      aria-label="Agent is working"
      className="flex items-center gap-2 px-[2px] py-[4px] text-[11.5px] leading-[1.4] text-subtle-foreground"
    >
      <Spinner aria-hidden className="size-3 text-muted-foreground" />
      {line.elapsed === null ? null : (
        <span className="tabular-nums text-subtle-foreground/80">{line.elapsed}</span>
      )}
    </div>
  );
}

/** Self-contained status row that owns its clock so timer ticks never re-render the rest of the timeline. */
export function LiveTurnStatusRow({
  busy,
  turnStartedAt,
  noticeOwnsStatus,
  onStop,
}: {
  busy: boolean;
  turnStartedAt: number | null;
  noticeOwnsStatus: boolean;
  onStop?: () => void;
}) {
  const clock = useTurnClock(busy, turnStartedAt);
  const line = turnLineFor(busy, turnStartedAt, clock, noticeOwnsStatus);
  return <TurnStatusRow line={line} onStop={onStop} />;
}

/** The row's model, recomputed on each tick and on each change of turn. */
export function turnLineFor(
  busy: boolean,
  turnStartedAt: number | null,
  clock: { now: number; lastTurnMs: number | null },
  noticeOwnsStatus: boolean,
): TurnLine {
  return turnStatusLine({
    busy,
    startedAt: turnStartedAt,
    now: clock.now,
    lastTurnMs: clock.lastTurnMs,
    noticeOwnsStatus,
  });
}
