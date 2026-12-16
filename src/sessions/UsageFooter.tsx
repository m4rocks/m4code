import { ExternalLink, Gauge, TrendingDown, TrendingUp } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import { MeterBar, harnessMeterTone } from "@/components/MeterBar";
import { RefreshButton } from "@/components/RefreshButton";
import { formatDuration, formatResetIn } from "@/context/format.logic";
import { harnessLabel } from "@/context/session.logic";
import {
  usagePools,
  windowElapsedShare,
  windowFraction,
  windowPace,
  windowPaceMark,
  type UsagePool,
} from "@/context/usage.logic";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { useNow } from "@/hooks/useNow";
import { messageOf } from "@/lib/errors";
import type { Harness } from "@/protocol/Harness";
import type { Pace } from "@/protocol/Pace";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { usePlatform } from "@/platform/usePlatform";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { DeviceScopeSelect } from "@/settings/rows";
import { settingChoice } from "@/settings/settings.logic";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/ui/hover-card";

import { wakeTimeLabel } from "./sessionList.logic";

/**
 * The foot of the sessions sidebar, as the old app drew it: a 30px label column holding the refresh control and each
 * harness's mark, then two equal columns of 16px bars for the five-hour and seven-day windows. A bar carries the
 * share on the left and the reset countdown on the right inside itself; a reading older than a quarter of an hour is
 * dimmed, and a harness with no reading yet still gets its row, with two empty bars.
 */

/** After this long a reading is shown dim: the reset time stays true, but the share may have moved. */
const STALE_AFTER_MS = 15 * 60_000;

/** Where a provider's usage lives, for the one link the footer carries. */
const DASHBOARDS: Partial<Record<Harness, string>> = {
  claude: "https://claude.ai/settings/usage",
  opencode: "https://opencode.ai/console",
  antigravity: "https://antigravity.google.com/remote?settingsOpen=true&settingsScreen=Models",
};

/**
 * The marks a row's label column shows: the harness's own, or, for a model group of a split reading, the providers
 * the group runs (Antigravity's "Claude and GPT models" shows both), as the old footer drew them.
 */
function marksFor(harness: Harness, pool: string | null): Harness[] {
  if (pool !== null && /claude/i.test(pool)) return /gpt/i.test(pool) ? ["claude", "codex"] : ["claude"];
  return [harness];
}

/** `2h 15m`, `3d 4h`, `45m`: the countdown inside a bar, in the old app's two largest units. */
function countdown(resetsAt: number | null, now: number): string | null {
  const period = formatResetIn(resetsAt, now);
  if (period === null) return null;
  return period.replace(" ", "");
}

function PopoverRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-3">
      <span className="text-subtle-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function PaceSummary({ pace }: { pace: Exclude<Pace, { kind: "unknown" }> }) {
  if (pace.kind === "ahead") {
    return (
      <span className="inline-flex items-center gap-1 text-warning">
        <TrendingUp aria-hidden className="size-3.5 shrink-0" />
        <span>Ahead (+{Math.round(pace.points)}%)</span>
      </span>
    );
  }
  if (pace.kind === "behind") {
    return (
      <span className="inline-flex items-center gap-1 text-success">
        <TrendingDown aria-hidden className="size-3.5 shrink-0" />
        <span>Under (-{Math.round(pace.points)}%)</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-muted-foreground">
      <Gauge aria-hidden className="size-3.5 shrink-0" />
      <span>On pace</span>
    </span>
  );
}

function updatedLabel(checkedAt: number, now: number): string {
  const age = Math.max(0, now - checkedAt);
  return age < 60_000 ? "just now" : `${formatDuration(age)} ago`;
}

function Meter({
  harness,
  poolName,
  windowLabel,
  window,
  left,
  now,
}: {
  harness: Harness;
  poolName: string | null;
  windowLabel: string;
  window: UsageWindow | undefined;
  left: boolean;
  now: number;
}) {
  const touch = useMediaQuery("(max-width: 767px), (pointer: coarse)");
  const Card = touch ? Popover : HoverCard;
  const Trigger = touch ? PopoverTrigger : HoverCardTrigger;
  const Content = touch ? PopoverContent : HoverCardContent;
  const used = window === undefined ? null : windowFraction(window.usedPct);
  const stale = window !== undefined && now - window.checkedAt > STALE_AFTER_MS;
  const shown = used === null ? null : left ? 1 - used : used;
  // A window that has never been used reports a reset at 0 rather than none: it has nothing to count down to.
  const resetsAt = window !== undefined && window.resetsAt ? window.resetsAt : null;
  const reset = resetsAt === null ? null : countdown(resetsAt, now);
  const resetFull = resetsAt === null ? null : formatResetIn(resetsAt, now);
  const elapsed = window === undefined ? null : windowElapsedShare(window, now);
  const mark = window === undefined ? null : windowPaceMark(window, now, left);
  const pace = window === undefined ? ({ kind: "unknown" } as const) : windowPace(window, now);
  const usedPct = used === null ? null : Math.round(used * 100);
  const leftPct = usedPct === null ? null : 100 - usedPct;
  const heading = poolName === null ? harnessLabel(harness) : `${harnessLabel(harness)} · ${poolName}`;
  const ariaLabel =
    window === undefined
      ? `${heading} ${windowLabel}: no reading yet`
      : `${heading} ${windowLabel}: ${left ? `${leftPct}% left` : `${usedPct}% used`}${resetFull === null ? "" : resetFull === "now" ? ", resets now" : `, resets in ${resetFull}`}`;

  return (
    <Card>
      <Trigger asChild>
        <MeterBar
          fraction={shown}
          severity={used}
          detail={reset}
          tone={harnessMeterTone(harness)}
          dimmed={stale}
          mark={mark}
          role={touch ? "button" : undefined}
          onKeyDown={touch ? (event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.currentTarget.click();
            }
          } : undefined}
          tabIndex={0}
          aria-label={ariaLabel}
          className="cursor-default outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      </Trigger>
      <Content side={touch ? "top" : "right"} align="end" className="w-64 max-md:w-full p-3 text-xs" aria-label={ariaLabel}>
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <span className="flex shrink-0 items-center gap-[3px]">
              {marksFor(harness, poolName).map((markHarness) => (
                <HarnessLogo key={markHarness} harness={markHarness} className="size-3" />
              ))}
            </span>
            <span className="truncate">{heading}</span>
          </span>
          <span className="shrink-0 text-[11px] text-subtle-foreground">{windowLabel}</span>
        </div>

        {window === undefined || usedPct === null || leftPct === null ? (
          <p className="mt-2 border-t border-border/60 pt-2 text-muted-foreground">No reading yet.</p>
        ) : (
          <div className="mt-2 flex flex-col gap-1 border-t border-border/60 pt-2">
            <PopoverRow label={left ? "Left" : "Used"}>
              {left ? `${leftPct}% (${usedPct}% used)` : `${usedPct}% (${leftPct}% left)`}
            </PopoverRow>
            {pace.kind === "unknown" ? null : (
              <PopoverRow label="Pace">
                <PaceSummary pace={pace} />
              </PopoverRow>
            )}
            {elapsed === null ? null : (
              <PopoverRow label="Even pace">
                {left ? `${Math.round((1 - elapsed) * 100)}% left by now` : `${Math.round(elapsed * 100)}% used by now`}
              </PopoverRow>
            )}
            {resetsAt === null ? null : (
              <PopoverRow label="Resets">
                {resetFull === "now"
                  ? "now"
                  : `${wakeTimeLabel(resetsAt, now)}${resetFull === null ? "" : ` · in ${resetFull}`}`}
              </PopoverRow>
            )}
            <PopoverRow label="Updated">
              <span>{updatedLabel(window.checkedAt, now)}</span>
              {stale ? <span className="text-warning"> · stale</span> : null}
            </PopoverRow>
          </div>
        )}
      </Content>
    </Card>
  );
}

function SourceRow({ harness, pool, left, now }: { harness: Harness; pool: UsagePool; left: boolean; now: number }) {
  const title = pool.name === null ? harnessLabel(harness) : `${harnessLabel(harness)}: ${pool.name}`;
  return (
    <div className="flex items-center gap-1.5">
      <span className="flex w-[30px] shrink-0 items-center justify-center gap-[3px]" title={title}>
        {marksFor(harness, pool.name).map((mark) => (
          <HarnessLogo key={mark} harness={mark} className="size-3" />
        ))}
      </span>
      <Meter harness={harness} poolName={pool.name} windowLabel="5-hour" window={pool.five} left={left} now={now} />
      <Meter harness={harness} poolName={pool.name} windowLabel="7-day" window={pool.seven} left={left} now={now} />
    </div>
  );
}

/** A harness with no reading yet still gets its row, with two empty bars. */
const EMPTY_POOL: UsagePool = { key: "", name: null, five: undefined, seven: undefined };

export function UsageFooter() {
  const environments = useAppStore((state) => state.environments);
  const primary = useAppStore((state) => state.primaryHostId);
  const picked = useAppStore((state) => state.usageHostId);
  const devices = Object.values(environments).filter((env) => env.status === "open");
  const source = devices.find((env) => env.id === picked) ?? devices.find((env) => env.id === primary) ?? devices[0];
  const windows = useAppStore((state) => source?.usage ?? state.usage);
  const harnesses = useAppStore((state) => source?.harnesses ?? state.harnesses);
  const settings = useAppStore((state) => state.settings);
  const left = settingChoice(settings, "usage_display", ["used", "left"] as const, "used") === "left";
  const now = useNow();
  const platform = usePlatform();

  // As the old app's foot read it: an enabled harness whose adapter can read limits gets its bars, and one that cannot
  // but whose provider has a dashboard gets the link instead.
  const rows = harnesses
    .filter((info) => info.enabled)
    .map((info) => ({
      harness: info.harness,
      bars: info.capabilities.includes("usage"),
      dashboard: DASHBOARDS[info.harness] ?? null,
    }))
    .filter((row) => row.bars || row.dashboard !== null);

  const poolsOf = (harness: Harness): UsagePool[] => {
    const pools = usagePools(windows.filter((window) => window.harness === harness));
    return pools.length === 0 ? [EMPTY_POOL] : pools;
  };

  const refresh = async () => {
    try {
      // Forced: the button is the reader asking for a reading now, not waiting for the poll to go stale.
      const next = await api.usageWindows(true, source?.id);
      const store = useAppStore.getState();
      if (source && store.environments[source.id]) {
        store.applyEnvironmentEvent(source.id, { type: "usage", windows: next });
      } else if (!source && !store.primaryHostId) {
        useAppStore.setState({ usage: next });
      }
    } catch (cause) {
      toast.error("Could not read the usage limits", { description: messageOf(cause) });
    }
  };

  if (rows.length === 0 && devices.length < 2) return null;

  return (
    <footer className="flex shrink-0 flex-col gap-1.5 border-t border-border px-3.5 py-3">
      {source && devices.length > 1 && (
        <DeviceScopeSelect envs={devices} hostId={source.id} onPickHost={(usageHostId) => useAppStore.setState({ usageHostId })}
          ariaLabel="Usage device" compact className="w-full" />
      )}
      {rows.length === 0 ? <p className="text-xs text-muted-foreground">No usage available on this device.</p> :
      <div className="flex items-center gap-1.5">
        <RefreshButton
          label="Refresh usage limits"
          onRefresh={refresh}
          className="h-6 w-[30px] shrink-0 rounded-[5px] text-subtle-foreground [&_svg:not([class*='size-'])]:size-[13px]"
        />
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-semibold text-subtle-foreground uppercase">
          {left ? "5h left" : "5 hour"}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-semibold text-subtle-foreground uppercase">
          {left ? "7d left" : "7 day"}
        </span>
      </div>}

      {rows.map((row, index) => (
        <Fragment key={row.harness}>
          {index === 0 ? null : <div className="my-[2px] h-px w-full bg-border" />}
          {row.bars ? (
            <div className="flex flex-col gap-1.5">
              {poolsOf(row.harness).map((pool) => (
                <SourceRow key={pool.key} harness={row.harness} pool={pool} left={left} now={now} />
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <span className="grid w-[30px] shrink-0 place-items-center" title={harnessLabel(row.harness)}>
                <HarnessLogo harness={row.harness} className="size-3" />
              </span>
              <button
                type="button"
                data-touch="off"
                onClick={() => void platform?.openExternal(row.dashboard ?? "")}
                className="flex h-6 min-w-0 flex-1 items-center justify-between gap-1 rounded-[5px] border border-panel-border bg-background px-2 text-[12px] text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
              >
                <span className="min-w-0 truncate">Usage dashboard</span>
                <ExternalLink aria-hidden className="size-[11.5px] shrink-0" />
              </button>
            </div>
          )}
        </Fragment>
      ))}
    </footer>
  );
}
