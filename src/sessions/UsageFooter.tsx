import { ChevronDown, ExternalLink, Gauge, TrendingDown, TrendingUp } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import { MeterBar, type MeterBarProps } from "@/components/MeterBar";
import { RefreshButton } from "@/components/RefreshButton";
import { formatDuration, formatResetIn } from "@/context/format.logic";
import {
  agentRoom,
  usagePools,
  windowElapsedShare,
  windowFraction,
  windowPace,
  windowPaceMark,
  type UsagePool,
} from "@/context/usage.logic";
import { TOUCH_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { useNow } from "@/hooks/useNow";
import { messageOf } from "@/lib/errors";
import { harnessColorClass, harnessLabel } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { Pace } from "@/protocol/Pace";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { usePlatform } from "@/platform/usePlatform";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { DeviceScopeSelect } from "@/settings/rows";
import { settingChoice } from "@/settings/settings.logic";
import { useShellLayout } from "@/shell/layout";
import { Button } from "@/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/ui/hover-card";

import { wakeTimeLabel } from "./sessionList.logic";

/**
 * The foot of the sessions sidebar, as the old app drew it: a label column holding the refresh control and each
 * harness's name, then two equal columns of meters for the five-hour and seven-day windows. A meter reads the
 * share on the left and the reset countdown on the right over its bar; a reading older than a quarter of an hour is
 * dimmed, and a harness with no reading yet still gets its row, with two empty bars.
 *
 * Under a finger each row is one target whose details hold both of its windows.
 */

const LABEL_COLUMN = "w-[60px] shrink-0";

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
  return marksFor(harness, poolName).map((mark) => <HarnessLogo key={mark} harness={mark} className="size-3.5" />);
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
      {aside === undefined ? null : <span className="shrink-0 text-[12px] text-subtle-foreground">{aside}</span>}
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
  reading,
  ...rest
}: { reading: Reading } & Omit<MeterBarProps, "fraction">) {
  return (
    <MeterBar
      fraction={reading.shown}
      severity={reading.used}
      // The reset matters once a window runs short; before that it is one more number, and the details have it.
      detail={reading.used !== null && reading.used >= 0.7 ? reading.reset : null}
      // One neutral fill, so the only colours in the foot are the ones that warn.
      tone="bg-muted-foreground"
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

/** The label column: a name short enough to sit beside two meters. */
const SHORT_NAME: Record<Harness, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  vibe: "Mistral",
};

function SourceName({ harness, poolName, title }: { harness: Harness; poolName: string | null; title?: string }) {
  return (
    <span className={cn(LABEL_COLUMN, "truncate text-left text-[12.5px] text-muted-foreground")} title={title}>
      {poolName === null ? SHORT_NAME[harness] : marksFor(harness, poolName).map((mark) => mark === harness ? "Gemini" : mark === "codex" ? "GPT" : SHORT_NAME[mark]).join(", ")}
    </span>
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
      <div className="flex items-center gap-2.5">
        <SourceName harness={harness} poolName={pool.name} title={title} />
        <Meter harness={harness} poolName={pool.name} windowLabel="5-hour" reading={five} left={left} now={now} />
        <Meter harness={harness} poolName={pool.name} windowLabel="7-day" reading={seven} left={left} now={now} />
      </div>
    );
  }

  // A meter is too small to aim a finger at, and growing each bar to a finger's size made the footer tall. The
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
          className="-mx-1 flex h-8 items-center gap-2.5 rounded-md px-1 outline-none focus-visible:ring-1 focus-visible:ring-ring active:bg-row-hover"
        >
          <SourceName harness={harness} poolName={pool.name} />
          <ReadingBar reading={five} aria-hidden />
          <ReadingBar reading={seven} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-64 max-md:w-full p-3 text-xs" aria-label={heading}>
        <DetailsHeading harness={harness} poolName={pool.name} />
        {([["5-hour", five], ["7-day", seven]] as const).map(([label, reading]) => (
          <div key={label} className="mt-3">
            <div className="text-[12.5px] font-medium text-subtle-foreground">{label}</div>
            <WindowDetails reading={reading} left={left} now={now} />
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** Folded, an agent is one line: the window that will stop it first, and when that one is back once it runs short. */
function BriefRow({ harness, windows, left, now, onOpen }: { harness: Harness; windows: UsageWindow[]; left: boolean; now: number; onOpen: () => void }) {
  const room = agentRoom(windows, harness, now);
  const short = room !== null && room.used >= 70;
  const label = room === null ? "no reading yet" : `${left ? 100 - room.used : room.used}% ${left ? "left" : "used"}`;
  return (
    <button
      type="button"
      data-touch="off"
      onClick={onOpen}
      aria-label={`${harnessLabel(harness)} usage: ${label}. Show every window`}
      title={room?.resetsAt ? `${label}, resets ${wakeTimeLabel(room.resetsAt, now)}` : label}
      className="flex h-6 w-full min-w-0 items-center gap-2.5 rounded-md px-1 text-left text-[13px] outline-none transition-colors hover:bg-row-hover focus-visible:ring-1 focus-visible:ring-ring max-md:h-8"
    >
      <HarnessLogo harness={harness} className={cn("size-3 shrink-0", harnessColorClass(harness))} />
      <span className="w-[68px] shrink-0 truncate text-muted-foreground">{SHORT_NAME[harness]}</span>
      <span className="relative h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-input">
        <span
          className={cn("absolute inset-y-0 left-0 rounded-full", room === null ? "" : room.used >= 90 ? "bg-destructive" : short ? "bg-warning" : "bg-muted-foreground")}
          style={{ width: `${room === null ? 0 : left ? 100 - room.used : room.used}%` }}
        />
      </span>
      <span className={cn("shrink-0 text-right tabular-nums", short ? "text-foreground" : "min-w-8 text-muted-foreground")}>
        {room === null ? "—" : room.used >= 100 && room.resetsAt !== null ? `back in ${countdown(room.resetsAt, now)}` : `${left ? 100 - room.used : room.used}%`}
      </span>
    </button>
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

  // As the old app's foot read it: an enabled harness whose adapter can read limits gets its bars, and one that cannot
  // but whose provider has a dashboard gets the link instead.
  const rows = harnesses
    .filter((info) => info.enabled)
    .map((info) => ({
      harness: info.harness,
      bars: info.capabilities.includes("usage"),
      dashboard: DASHBOARDS[info.harness] ?? null,
    }))
    .filter((row) => row.bars || row.dashboard !== null)
    // Meters stay together, with the links that stand in for one under them.
    .sort((a, b) => Number(b.bars) - Number(a.bars));

  const open = useShellLayout((state) => state.usageOpen);
  const toggle = useShellLayout.getState().toggleUsage;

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

  const columnLabels = (
    <>
      <span className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium text-subtle-foreground">
        {left ? "5h left" : "5 hour"}
      </span>
      <span className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium text-subtle-foreground">
        {left ? "7d left" : "7 day"}
      </span>
    </>
  );

  if (!open) {
    return (
      <footer aria-label="Usage" className="mx-2 mb-2 flex shrink-0 flex-col rounded-[var(--panel-radius)] bg-background px-1.5 py-1.5">
        {rows.filter((row) => row.bars).map((row) => (
          <BriefRow key={row.harness} harness={row.harness} windows={windows} left={left} now={now} onOpen={toggle} />
        ))}
      </footer>
    );
  }

  // Unfolded on a short screen it stops at half the height and scrolls rather than squeeze the session list.
  return (
    <footer className={cn("mx-2 mb-2 flex max-h-[50dvh] shrink-0 flex-col gap-2.5 overflow-y-auto rounded-[var(--panel-radius)] bg-background px-2.5 py-2.5", touch && "gap-1")}>
      {source && devices.length > 1 && (
        <DeviceScopeSelect envs={devices} hostId={source.id} onPickHost={(usageHostId) => useAppStore.setState({ usageHostId })}
          ariaLabel="Usage device" compact className="w-full" />
      )}
      {rows.length === 0 ? <p className="text-xs text-muted-foreground">No usage available on this device.</p> :
      <div className="flex items-center gap-2.5">
        <span className={LABEL_COLUMN}>
        <RefreshButton
          label="Refresh usage limits"
          onRefresh={refresh}
          className={cn("-ml-1.5 size-6 shrink-0 rounded-[5px] text-subtle-foreground [&_svg:not([class*='size-'])]:size-[13px]")}
        />
        </span>
        {columnLabels}
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Show less" title="Show less" onClick={toggle} className="-mr-1 size-6 text-subtle-foreground">
          <ChevronDown aria-hidden className="size-[13px]" />
        </Button>
      </div>}

      {rows.map((row) => (
        <Fragment key={row.harness}>
          {row.bars ? (
            <div className={cn("flex flex-col", !touch && "gap-2.5")}>
              {poolsOf(row.harness).map((pool) => (
                <SourceRow key={pool.key} harness={row.harness} pool={pool} left={left} now={now} touch={touch} />
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-2.5">
              <SourceName harness={row.harness} poolName={null} />
              <button
                type="button"
                data-touch="off"
                onClick={() => void platform?.openExternal(row.dashboard ?? "")}
                className="flex h-6 min-w-0 flex-1 items-center justify-between gap-1 rounded-[3px] text-[12.5px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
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
