import { ChevronDown, ChevronUp, ExternalLink, Gauge, TrendingDown, TrendingUp } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import { MeterBar, harnessMeterTone, type MeterBarProps } from "@/components/MeterBar";
import { RefreshButton } from "@/components/RefreshButton";
import { formatDuration, formatResetIn } from "@/context/format.logic";
import { harnessLabel } from "@/context/session.logic";
import {
  tightestWindow,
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
import { cn } from "@/lib/utils";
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
 * harness's mark, then two equal columns of 20px bars for the five-hour and seven-day windows. A bar carries the
 * share on the left and the reset countdown on the right inside itself; a reading older than a quarter of an hour is
 * dimmed, and a harness with no reading yet still gets its row, with two empty bars.
 *
 * Under a finger it takes less room: it folds to one line for the window closest to its limit until it is opened, and
 * each open row is one target whose details hold both of its windows.
 */

/** After this long a reading is shown dim: the reset time stays true, but the share may have moved. */
const STALE_AFTER_MS = 15 * 60_000;

/** Where the footer goes to its one-line, one-target-per-row form: the same screens the touch-target rule grows. */
const TOUCH_QUERY = "(max-width: 767px), (pointer: coarse)";

/** Whether the footer was left open on a touch screen. */
const OPEN_KEY = "m4code.usageFooterOpen";

function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeOpen(open: boolean): void {
  try {
    localStorage.setItem(OPEN_KEY, open ? "1" : "0");
  } catch {
    // Without storage the footer starts folded next time; that is all.
  }
}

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

/** Everything the footer says about one window, worked out once for its bar, its label and its details. */
interface Reading {
  window: UsageWindow | undefined;
  used: number | null;
  stale: boolean;
  shown: number | null;
  resetsAt: number | null;
  reset: string | null;
  resetFull: string | null;
  elapsed: number | null;
  mark: number | null;
  pace: Pace;
  usedPct: number | null;
  leftPct: number | null;
}

function readingOf(window: UsageWindow | undefined, left: boolean, now: number): Reading {
  const used = window === undefined ? null : windowFraction(window.usedPct);
  // A window that has never been used reports a reset at 0 rather than none: it has nothing to count down to.
  const resetsAt = window !== undefined && window.resetsAt ? window.resetsAt : null;
  const usedPct = used === null ? null : Math.round(used * 100);
  return {
    window,
    used,
    stale: window !== undefined && now - window.checkedAt > STALE_AFTER_MS,
    shown: used === null ? null : left ? 1 - used : used,
    resetsAt,
    reset: resetsAt === null ? null : countdown(resetsAt, now),
    resetFull: resetsAt === null ? null : formatResetIn(resetsAt, now),
    elapsed: window === undefined ? null : windowElapsedShare(window, now),
    mark: window === undefined ? null : windowPaceMark(window, now, left),
    pace: window === undefined ? ({ kind: "unknown" } as const) : windowPace(window, now),
    usedPct,
    leftPct: usedPct === null ? null : 100 - usedPct,
  };
}

function headingOf(harness: Harness, poolName: string | null): string {
  return poolName === null ? harnessLabel(harness) : `${harnessLabel(harness)} · ${poolName}`;
}

/** `5-hour: 45% used, resets in 4h`, for a screen reader. */
function windowSummary(windowLabel: string, reading: Reading, left: boolean): string {
  if (reading.window === undefined) return `${windowLabel}: no reading yet`;
  const { resetFull } = reading;
  const share = left ? `${reading.leftPct}% left` : `${reading.usedPct}% used`;
  const reset = resetFull === null ? "" : resetFull === "now" ? ", resets now" : `, resets in ${resetFull}`;
  return `${windowLabel}: ${share}${reset}`;
}

function Marks({ harness, poolName }: { harness: Harness; poolName: string | null }) {
  return marksFor(harness, poolName).map((mark) => <HarnessLogo key={mark} harness={mark} className="size-3" />);
}

function DetailsHeading({ harness, poolName, aside }: { harness: Harness; poolName: string | null; aside?: string }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
        <span className="flex shrink-0 items-center gap-[3px]">
          <Marks harness={harness} poolName={poolName} />
        </span>
        <span className="truncate">{headingOf(harness, poolName)}</span>
      </span>
      {aside === undefined ? null : <span className="shrink-0 text-[11px] text-subtle-foreground">{aside}</span>}
    </div>
  );
}

function WindowDetails({ reading, left, now }: { reading: Reading; left: boolean; now: number }) {
  const { window, usedPct, leftPct, pace, elapsed, resetsAt, resetFull, stale } = reading;
  if (window === undefined || usedPct === null || leftPct === null) {
    return <p className="pt-1 text-muted-foreground">No reading yet.</p>;
  }
  return (
    <div className="flex flex-col gap-1 pt-1">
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
  );
}

function ReadingBar({
  harness,
  reading,
  ...rest
}: { harness: Harness; reading: Reading } & Omit<MeterBarProps, "fraction">) {
  return (
    <MeterBar
      fraction={reading.shown}
      severity={reading.used}
      detail={reading.reset}
      tone={harnessMeterTone(harness)}
      dimmed={reading.stale}
      mark={reading.mark}
      {...rest}
    />
  );
}

/** One bar under a mouse: hovering or focusing it shows that window's details beside the sidebar. */
function Meter({
  harness,
  poolName,
  windowLabel,
  reading,
  left,
  now,
}: {
  harness: Harness;
  poolName: string | null;
  windowLabel: string;
  reading: Reading;
  left: boolean;
  now: number;
}) {
  const ariaLabel = `${headingOf(harness, poolName)} ${windowSummary(windowLabel, reading, left)}`;
  return (
    <HoverCard>
      <HoverCardTrigger asChild>
        <ReadingBar
          harness={harness}
          reading={reading}
          tabIndex={0}
          aria-label={ariaLabel}
          className="cursor-default outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      </HoverCardTrigger>
      <HoverCardContent side="right" align="end" className="w-64 p-3 text-xs" aria-label={ariaLabel}>
        <DetailsHeading harness={harness} poolName={poolName} aside={windowLabel} />
        <div className="mt-2">
          <WindowDetails reading={reading} left={left} now={now} />
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

function SourceRow({
  harness,
  pool,
  left,
  now,
  touch,
}: {
  harness: Harness;
  pool: UsagePool;
  left: boolean;
  now: number;
  touch: boolean;
}) {
  const title = pool.name === null ? harnessLabel(harness) : `${harnessLabel(harness)}: ${pool.name}`;
  const five = readingOf(pool.five, left, now);
  const seven = readingOf(pool.seven, left, now);

  if (!touch) {
    return (
      <div className="flex items-center gap-1.5">
        <span className="flex w-[30px] shrink-0 items-center justify-center gap-[3px]" title={title}>
          <Marks harness={harness} poolName={pool.name} />
        </span>
        <Meter harness={harness} poolName={pool.name} windowLabel="5-hour" reading={five} left={left} now={now} />
        <Meter harness={harness} poolName={pool.name} windowLabel="7-day" reading={seven} left={left} now={now} />
      </div>
    );
  }

  // A 20px bar is too small to aim a finger at, and growing each bar to a finger's size made the footer tall. The
  // whole row is the target instead, and its details hold both windows.
  const heading = headingOf(harness, pool.name);
  const ariaLabel = `${heading} ${windowSummary("5-hour", five, left)}; ${windowSummary("7-day", seven, left)}`;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-touch="off"
          aria-label={ariaLabel}
          className="-mx-1 flex h-8 items-center gap-1.5 rounded-md px-1 outline-none focus-visible:ring-1 focus-visible:ring-ring active:bg-row-hover"
        >
          <span className="flex w-[30px] shrink-0 items-center justify-center gap-[3px]">
            <Marks harness={harness} poolName={pool.name} />
          </span>
          <ReadingBar harness={harness} reading={five} aria-hidden />
          <ReadingBar harness={harness} reading={seven} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-64 max-md:w-full p-3 text-xs" aria-label={heading}>
        <DetailsHeading harness={harness} poolName={pool.name} />
        {([["5-hour", five], ["7-day", seven]] as const).map(([label, reading]) => (
          <div key={label} className="mt-3">
            <div className="text-[11px] font-semibold text-subtle-foreground uppercase">{label}</div>
            <WindowDetails reading={reading} left={left} now={now} />
          </div>
        ))}
      </PopoverContent>
    </Popover>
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
  const touch = useMediaQuery(TOUCH_QUERY);
  const [open, setOpenState] = useState(readOpen);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    writeOpen(next);
  };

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

  if (touch && !open) {
    const tightest = tightestWindow(
      rows.filter((row) => row.bars).map((row) => ({ harness: row.harness, pools: poolsOf(row.harness) })),
    );
    const reading = tightest === null ? null : readingOf(tightest.window, left, now);
    const windowLabel = tightest?.column === "seven" ? "7-day" : "5-hour";
    const label =
      tightest === null || reading === null
        ? "Show usage limits"
        : `Show usage limits. Closest to its limit: ${headingOf(tightest.harness, tightest.pool.name)} ${windowSummary(windowLabel, reading, left)}`;
    return (
      <footer className="mx-2 mb-2 flex shrink-0 rounded-[var(--panel-radius)] bg-background px-1.5 py-1">
        <button
          type="button"
          aria-expanded={false}
          aria-label={label}
          onClick={() => setOpen(true)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {tightest === null || reading === null ? (
            <span className="min-w-0 flex-1 truncate text-left text-[11.5px] font-semibold text-subtle-foreground uppercase">
              Usage limits
            </span>
          ) : (
            <>
              <span className="flex w-[30px] shrink-0 items-center justify-center gap-[3px]">
                <Marks harness={tightest.harness} poolName={tightest.pool.name} />
              </span>
              <ReadingBar
                harness={tightest.harness}
                reading={reading}
                value={`${tightest.column === "seven" ? "7d" : "5h"} ${Math.round((reading.shown ?? 0) * 100)}%`}
                aria-hidden
              />
            </>
          )}
          <ChevronUp aria-hidden className="size-[14px] shrink-0 text-subtle-foreground" />
        </button>
      </footer>
    );
  }

  const columnLabels = (
    <>
      <span className="min-w-0 flex-1 truncate text-left text-[11.5px] font-semibold text-subtle-foreground uppercase">
        {left ? "5h left" : "5 hour"}
      </span>
      <span className="min-w-0 flex-1 truncate text-left text-[11.5px] font-semibold text-subtle-foreground uppercase">
        {left ? "7d left" : "7 day"}
      </span>
    </>
  );

  return (
    <footer className={cn("mx-2 mb-2 flex shrink-0 flex-col gap-2 rounded-[var(--panel-radius)] bg-background px-2.5 py-2.5", touch && "gap-1")}>
      {source && devices.length > 1 && (
        <DeviceScopeSelect envs={devices} hostId={source.id} onPickHost={(usageHostId) => useAppStore.setState({ usageHostId })}
          ariaLabel="Usage device" compact className="w-full" />
      )}
      {rows.length === 0 ? <p className="text-xs text-muted-foreground">No usage available on this device.</p> :
      <div className="flex items-center gap-1.5">
        <RefreshButton
          label="Refresh usage limits"
          onRefresh={refresh}
          // Grown to a finger's width, it still takes only the 30px label column, so the column names sit over their bars.
          className={cn("h-6 w-[30px] shrink-0 rounded-[5px] text-subtle-foreground [&_svg:not([class*='size-'])]:size-[13px]", touch && "-mx-[5px]")}
        />
        {touch ? (
          <button
            type="button"
            aria-expanded
            aria-label="Hide usage limits"
            onClick={() => setOpen(false)}
            className="relative flex min-w-0 flex-1 items-center gap-1.5 rounded-md outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {columnLabels}
            <ChevronDown aria-hidden className="absolute right-1 size-[14px] text-subtle-foreground" />
          </button>
        ) : (
          columnLabels
        )}
      </div>}

      {rows.map((row) => (
        <Fragment key={row.harness}>
          {row.bars ? (
            <div className={cn("flex flex-col", !touch && "gap-1.5")}>
              {poolsOf(row.harness).map((pool) => (
                <SourceRow key={pool.key} harness={row.harness} pool={pool} left={left} now={now} touch={touch} />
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
                className="flex h-6 min-w-0 flex-1 items-center justify-between gap-1 rounded-[5px] bg-secondary px-2 text-[12px] text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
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
