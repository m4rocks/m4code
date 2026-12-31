import { useCallback, useSyncExternalStore } from "react";

/**
 * The clock, roughly: enough for "resets in 4h 5m" to stay honest without re-rendering on every frame.
 * One shared, refcounted interval per cadence serves every caller (mirroring `sessions/useClock`), so the
 * 1s countdowns and the minute clocks each cost a single timer however many components are mounted.
 */

interface ClockBucket {
  now: number;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
}

const buckets = new Map<number, ClockBucket>();

function bucketFor(intervalMs: number): ClockBucket {
  let bucket = buckets.get(intervalMs);
  if (bucket === undefined) {
    bucket = { now: Date.now(), listeners: new Set(), timer: null };
    buckets.set(intervalMs, bucket);
  }
  return bucket;
}

function subscribeBucket(intervalMs: number, listener: () => void): () => void {
  const bucket = bucketFor(intervalMs);
  bucket.listeners.add(listener);
  // A reader joining an active bucket should not draw the reading from up to one interval ago.
  bucket.now = Date.now();
  if (bucket.timer === null) {
    bucket.timer = setInterval(() => {
      bucket.now = Date.now();
      for (const tick of bucket.listeners) tick();
    }, intervalMs);
  }
  return () => {
    bucket.listeners.delete(listener);
    if (bucket.listeners.size === 0 && bucket.timer !== null) {
      clearInterval(bucket.timer);
      bucket.timer = null;
      buckets.delete(intervalMs);
    }
  };
}

export function useNow(intervalMs = 60_000): number {
  const subscribe = useCallback((onChange: () => void) => subscribeBucket(intervalMs, onChange), [intervalMs]);
  const getSnapshot = useCallback(() => bucketFor(intervalMs).now, [intervalMs]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
