import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";
import { cn } from "@/lib/utils";

import { formatCost, formatPercent, formatResetIn, formatTokens } from "./format.logic";
import { PanelSection } from "./PanelSection";
import { EmptyLine, MetaRow, Meter } from "./parts";
import { harnessLabel } from "./session.logic";
import {
  contextFraction,
  paceReading,
  spendMetric,
  spendSeries,
  spendValues,
  sparkline,
  windowFraction,
  windowTone,
  type PaceTone,
  type SpendPoint,
} from "./usage.logic";
import { useNow } from "./useNow";
import { useUsageSpend } from "./useUsageSpend";

/** How many days the sparkline covers. */
const SPEND_DAYS = 14;

const PACE_TONE: Record<PaceTone, string> = {
  muted: "text-subtle-foreground",
  success: "text-success",
  warning: "text-warning",
};

function SpendSparkline({ points }: { points: SpendPoint[] }) {
  const metric = spendMetric(points);
  const values = spendValues(points, metric);
  const shape = sparkline(values, 100, 22);
  const total = values.reduce((sum, value) => sum + value, 0);
  const caption = metric === "cost" ? (formatCost(total) ?? "$0.00") : formatTokens(total);
  return (
    <div className="flex flex-col gap-1 px-1 pt-1">
      <div className="flex items-baseline gap-1">
        <span className="text-[10px] text-subtle-foreground">Spend, {SPEND_DAYS} days</span>
        <span className="ml-auto font-mono text-[10px] text-muted-foreground tabular-nums">{caption}</span>
      </div>
      {values.length === 0 ? (
        <span className="text-[10px] text-subtle-foreground">Nothing spent yet.</span>
      ) : (
        <svg
          viewBox="0 0 100 22"
          preserveAspectRatio="none"
          role="img"
          aria-label={`Spending of the last ${SPEND_DAYS} days`}
          className="h-6 w-full"
        >
          <path d={shape.area} className="fill-info/15" />
          <path
            d={shape.line}
            className="fill-none stroke-info"
            strokeWidth={1.25}
            vectorEffect="non-scaling-stroke"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </svg>
      )}
    </div>
  );
}

/**
 * The harness windows (Claude's five hours, its week), then this session's share of them: tokens, cost, context,
 * and the shape spending has taken over the last two weeks.
 */

export function UsageSection({ thread }: { thread: ThreadSummary | null }) {
  const windows = useAppStore((state) => state.usage);
  const now = useNow();
  const spend = useUsageSpend(thread === null ? null : SPEND_DAYS);
  const points = spendSeries(spend.days);
  const context = contextFraction(thread?.context ?? null);

  return (
    <PanelSection title="Usage" badge={windows.length === 0 ? undefined : windows.length}>
      {windows.length === 0 ? (
        <EmptyLine>No usage limits reported.</EmptyLine>
      ) : (
        <ul className="flex flex-col gap-2 px-1">
          {windows.map((window) => {
            const pace = paceReading(window.pace);
            const reset = formatResetIn(window.resetsAt, now);
            const used = window.usedPct === null ? null : formatPercent(windowFraction(window.usedPct));
            return (
              <li key={`${window.harness}:${window.id}`} className="flex flex-col gap-1">
                <div className="flex items-baseline gap-1.5">
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground" title={window.id}>
                    {window.label}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                    {used ?? "—"}
                  </span>
                </div>
                <Meter value={windowFraction(window.usedPct)} tone={windowTone(window.usedPct)} />
                <div className="flex items-baseline gap-1 text-[10px] text-subtle-foreground">
                  <span>{harnessLabel(window.harness)}</span>
                  {reset !== null && <span className="truncate">· resets in {reset}</span>}
                  {pace !== null && <span className={cn("ml-auto shrink-0", PACE_TONE[pace.tone])}>{pace.text}</span>}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {thread !== null && (
        <div className="mt-2 flex flex-col">
          <MetaRow label="Tokens">{formatTokens(thread.tokens)}</MetaRow>
          <MetaRow label="Cost">{formatCost(thread.costUsd) ?? "—"}</MetaRow>
          <MetaRow label="Context">
            {context === null
              ? "—"
              : `${formatPercent(context)} of ${formatTokens(thread.context?.size ?? 0)}`}
          </MetaRow>
          {context !== null && <Meter className="mx-1 mt-0.5" value={context} />}
          <SpendSparkline points={points} />
        </div>
      )}
    </PanelSection>
  );
}
