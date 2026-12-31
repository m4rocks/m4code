import { useSyncExternalStore } from "react";

/**
 * The sidebar's clock: one interval for every row, and a row re-renders only when what it draws from the clock
 * changes. A tick that leaves `5m` reading `5m` costs a row one selector call, not a render.
 */

const TICK_MS = 30_000;

let now = Date.now();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function tick(): void {
  now = Date.now();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Refresh for the reader joining an active clock so a newly mounted row never starts on a stale time.
  now = Date.now();
  if (timer === null) {
    timer = setInterval(tick, TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** What `select` makes of the current time; return a string, number or boolean so equal readings skip the render. */
export function useClock<T extends string | number | boolean | null>(select: (now: number) => T): T {
  return useSyncExternalStore(subscribe, () => select(now));
}

/** The real time, for work done at the moment of a click (pause, snooze, swipe). */
export function clockNow(): number {
  return Date.now();
}
