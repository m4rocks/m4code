import { ExternalLink, RefreshCw } from "lucide-react";
import { Fragment } from "react";

import { formatResetIn } from "@/context/format.logic";
import { harnessLabel } from "@/context/session.logic";
import { windowFraction } from "@/context/usage.logic";
import { useNow } from "@/context/useNow";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { usePlatform } from "@/platform/usePlatform";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { HarnessLogo } from "@/settings/HarnessLogo";
import { settingChoice } from "@/settings/settings.logic";

/**
 * The foot of the sessions sidebar, as the old app drew it: a 30px label column holding the refresh control and each
 * harness's mark, then two equal columns of 16px bars for the five-hour and seven-day windows. A bar carries the
 * share on the left and the reset countdown on the right inside itself; a reading older than a quarter of an hour is
 * dimmed, and a harness with no reading yet still gets its row, with two empty bars.
 */

const FIVE_HOUR = "five_hour";
const SEVEN_DAY = "seven_day";
/** After this long a reading is shown dim: the reset time stays true, but the share may have moved. */
const STALE_AFTER_MS = 15 * 60_000;

/** Where a provider's usage lives, for the one link the footer carries. */
const DASHBOARDS: Partial<Record<Harness, string>> = {
  claude: "https://claude.ai/settings/usage",
  opencode: "https://opencode.ai/console",
  antigravity: "https://antigravity.google.com/remote?settingsOpen=true&settingsScreen=Models",
};

const TONES: Partial<Record<Harness, string>> = {
  claude: "bg-harness-claude",
  codex: "bg-harness-codex",
  antigravity: "bg-harness-antigravity",
};

function columnsFor(windows: UsageWindow[]): [UsageWindow | undefined, UsageWindow | undefined] {
  const five = windows.find((window) => window.id === FIVE_HOUR) ?? windows[0];
  const seven = windows.find((window) => window.id === SEVEN_DAY) ?? windows.find((window) => window !== five);
  return [five, seven];
}

/** `2h 15m`, `3d 4h`, `45m`: the countdown inside a bar, in the old app's two largest units. */
function countdown(resetsAt: number | null, now: number): string | null {
  const period = formatResetIn(resetsAt, now);
  if (period === null) return null;
  return period.replace(" ", "");
}

function Meter({
  harness,
  window,
  left,
  now,
}: {
  harness: Harness;
  window: UsageWindow | undefined;
  left: boolean;
  now: number;
}) {
  const used = window === undefined ? null : windowFraction(window.usedPct);
  const stale = window !== undefined && now - window.checkedAt > STALE_AFTER_MS;
  const shown = used === null ? null : left ? 1 - used : used;
  const percent = shown === null ? "—" : `${Math.round(shown * 100)}%`;
  const reset = window === undefined ? null : countdown(window.resetsAt, now);
  const tone =
    used !== null && used >= 0.9
      ? "bg-destructive"
      : used !== null && used >= 0.7
        ? "bg-warning"
        : (TONES[harness] ?? "bg-foreground");
  return (
    <div
      className="relative h-4 min-w-0 flex-1 overflow-hidden rounded-[3px] bg-row-hover"
      title={
        window === undefined ? "No reading yet" : `${window.label}${reset === null ? "" : `, resets in ${reset}`}`
      }
    >
      <div
        className={cn("absolute inset-y-0 left-0 rounded-[3px]", tone, stale ? "opacity-[0.18]" : "opacity-[0.32]")}
        style={{ width: `${Math.round((shown ?? 0) * 100)}%` }}
      />
      <div className="absolute inset-0 flex items-center justify-between gap-1 px-[5px] tabular-nums">
        <span
          className={cn(
            "text-[10.5px]",
            shown === null || stale ? "text-subtle-foreground" : "text-foreground",
          )}
        >
          {percent}
        </span>
        {reset === null ? null : (
          <span className={cn("truncate text-[10px]", stale ? "text-subtle-foreground" : "text-muted-foreground")}>
            {reset}
          </span>
        )}
      </div>
    </div>
  );
}

function SourceRow({ harness, windows, left, now }: { harness: Harness; windows: UsageWindow[]; left: boolean; now: number }) {
  const [five, seven] = columnsFor(windows);
  return (
    <div className="flex items-center gap-1.5">
      <span className="grid w-[30px] shrink-0 place-items-center" title={harnessLabel(harness)}>
        <HarnessLogo harness={harness} className="size-3" />
      </span>
      <Meter harness={harness} window={five} left={left} now={now} />
      <Meter harness={harness} window={seven} left={left} now={now} />
    </div>
  );
}

export function UsageFooter() {
  const windows = useAppStore((state) => state.usage);
  const harnesses = useAppStore((state) => state.harnesses);
  const settings = useAppStore((state) => state.settings);
  const left = settingChoice(settings, "usage_display", ["used", "left"] as const, "used") === "left";
  const now = useNow();
  const platform = usePlatform();

  const rows = harnesses
    .filter((info) => info.enabled && info.capabilities.includes("usage"))
    .map((info) => info.harness);
  const dashboard = rows.map((harness) => [harness, DASHBOARDS[harness]] as const).find(([, url]) => url !== undefined) ?? null;

  const refresh = () => {
    void api.usageWindows().then((next) => useAppStore.setState({ usage: next }));
  };

  if (rows.length === 0) return null;

  return (
    <footer className="flex shrink-0 flex-col gap-[3px] border-t border-border px-3.5 pt-2 pb-2.5">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label="Refresh usage limits"
          title="Refresh usage limits"
          onClick={refresh}
          className="grid w-[30px] shrink-0 place-items-center rounded-[3px] text-subtle-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          <RefreshCw aria-hidden className="size-[11px]" />
        </button>
        <span className="min-w-0 flex-1 truncate text-[10.5px] font-semibold text-subtle-foreground uppercase">
          {left ? "5h left" : "5 hour"}
        </span>
        <span className="min-w-0 flex-1 truncate text-[10.5px] font-semibold text-subtle-foreground uppercase">
          {left ? "7d left" : "7 day"}
        </span>
      </div>

      {rows.map((harness, index) => (
        <Fragment key={harness}>
          {index === 0 ? null : <div className="my-[2px] h-px w-full bg-border" />}
          <SourceRow
            harness={harness}
            windows={windows.filter((window) => window.harness === harness)}
            left={left}
            now={now}
          />
        </Fragment>
      ))}

      {dashboard === null ? null : (
        <>
          <div className="my-[2px] h-px w-full bg-border" />
          <div className="flex items-center gap-1.5">
            <span className="grid w-[30px] shrink-0 place-items-center">
              <HarnessLogo harness={dashboard[0]} className="size-3" />
            </span>
            <button
              type="button"
              onClick={() => void platform?.openExternal(dashboard[1] ?? "")}
              className="flex h-[18px] min-w-0 flex-1 items-center justify-between gap-1 rounded-[4px] border border-panel-border bg-background px-1.5 text-[10.5px] text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span className="min-w-0 truncate">Usage dashboard</span>
              <ExternalLink aria-hidden className="size-[10.5px] shrink-0" />
            </button>
          </div>
        </>
      )}
    </footer>
  );
}
