import { useEffect, useState } from "react";

/** The clock, roughly: enough for "resets in 4h 5m" to stay honest without re-rendering on every frame. */
export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
