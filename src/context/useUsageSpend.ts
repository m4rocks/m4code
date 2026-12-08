import { useEffect, useState } from "react";

import type { SpendDay } from "@/protocol/SpendDay";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";

/**
 * Daily spending for the sparkline. It is refetched when the usage windows change, because that is the host
 * saying the usage accounting moved.
 */

export interface UsageSpendResult {
  days: SpendDay[];
  error: string | null;
  loading: boolean;
}

/** `span` days of daily spending, or nothing when the panel has no use for it. */
export function useUsageSpend(span: number | null): UsageSpendResult {
  const usage = useAppStore((state) => state.usage);
  const [days, setDays] = useState<SpendDay[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (span === null) return;
    let cancelled = false;
    api.usageSpend(span).then(
      (rows) => {
        if (cancelled) return;
        setDays(rows);
        setError(null);
        setLoading(false);
      },
      (cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [span, usage]);

  return { days, error, loading: span !== null && loading };
}
