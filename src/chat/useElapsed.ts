import { useEffect, useState } from "react";

export function useElapsed(startedAt: number | null): number | null {
  const [elapsed, setElapsed] = useState<number | null>(null);

  useEffect(() => {
    if (startedAt === null) return;
    const id = window.setInterval(() => {
      setElapsed(Math.max(0, Date.now() - startedAt));
    }, 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  if (startedAt === null) return null;
  // The first second has no measurement yet; a live turn reads as zero rather than as nothing.
  return elapsed ?? 0;
}
