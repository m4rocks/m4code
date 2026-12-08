import { useEffect, useState } from "react";

/**
 * A clock for relative times. One interval for the whole list rather than a timer per row: a sidebar of a
 * hundred sessions should not schedule a hundred of them.
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
