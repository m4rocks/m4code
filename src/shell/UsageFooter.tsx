import { Settings } from "lucide-react";

import { formatResetIn } from "@/context/format.logic";
import { harnessLabel } from "@/context/session.logic";
import { windowFraction } from "@/context/usage.logic";
import { useNow } from "@/context/useNow";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { useAppStore } from "@/runtime/store";
import { HarnessLogo } from "@/settings/HarnessLogo";
import { settingChoice } from "@/settings/settings.logic";

import { runCommand } from "./commands";

/**
 * The foot of the sessions sidebar, as the old app had it: a column for the five-hour window and one for the weekly
 * window, a row per harness with its mark, and one bar each showing the share used (or left, as Settings says) with
 * when the window resets. A reading older than a quarter of an hour is dimmed.
 */

const FIVE_HOUR = "five_hour";
const SEVEN_DAY = "seven_day";
/** After this long a reading is shown dim: the reset time stays true, but the share may have moved. */
const STALE_AFTER_MS = 15 * 60_000;

function byHarness(windows: UsageWindow[]): Array<[Harness, UsageWindow[]]> {
  const groups = new Map<Harness, UsageWindow[]>();
  for (const window of windows) groups.set(window.harness, [...(groups.get(window.harness) ?? []), window]);
  return [...groups.entries()];
}

/** The harness's two windows by the ids the host reports, or the first two it does report. */
function columnsFor(windows: UsageWindow[]): [UsageWindow | undefined, UsageWindow | undefined] {
  const five = windows.find((window) => window.id === FIVE_HOUR) ?? windows[0];
  const seven = windows.find((window) => window.id === SEVEN_DAY) ?? windows.find((window) => window !== five);
  return [five, seven];
}

function Meter({ window, left, now }: { window: UsageWindow; left: boolean; now: number }) {
  const used = windowFraction(window.usedPct);
  const fill = left ? 1 - used : used;
  const reset = formatResetIn(window.resetsAt, now);
  const stale = now - window.checkedAt > STALE_AFTER_MS;
  const value = window.usedPct === null ? "—" : `${Math.round(fill * 100)}%`;
  return (
    <div
      className="flex min-w-0 flex-1 flex-col gap-1"
      title={`${window.label}${reset === null ? "" : `, resets in ${reset}`}`}
    >
      <div className="h-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full", used >= 0.8 ? "bg-warning" : "bg-foreground/60")}
          style={{ width: `${Math.round(fill * 100)}%` }}
        />
      </div>
      <div
        className={cn(
          "flex items-baseline gap-1 text-[10px] tabular-nums",
          stale ? "text-subtle-foreground/70" : "text-subtle-foreground",
        )}
      >
        <span>{value}</span>
        {reset === null ? null : <span className="ms-auto truncate">{reset}</span>}
      </div>
    </div>
  );
}

export function UsageFooter() {
  const windows = useAppStore((state) => state.usage);
  const settings = useAppStore((state) => state.settings);
  const left = settingChoice(settings, "usage_display", ["used", "left"] as const, "used") === "left";
  const now = useNow();
  const groups = byHarness(windows);

  return (
    <footer className="flex shrink-0 flex-col gap-1.5 border-t px-3 pt-2 pb-1">
      {groups.length === 0 ? null : (
        <>
          <div className="flex items-center gap-2 pb-0.5 text-[10px] font-medium tracking-wide text-subtle-foreground">
            <span className="w-6 shrink-0" />
            <span className="flex-1">{left ? "5h left" : "5 hour"}</span>
            <span className="flex-1">{left ? "7d left" : "7 day"}</span>
          </div>
          {groups.map(([harness, group]) => {
            const [five, seven] = columnsFor(group);
            return (
              <div key={harness} className="flex items-center gap-2">
                <span className="flex w-6 shrink-0 items-center" title={harnessLabel(harness)}>
                  <HarnessLogo harness={harness} className="size-3 text-subtle-foreground" />
                </span>
                {five === undefined ? null : <Meter window={five} left={left} now={now} />}
                {seven === undefined ? null : <Meter window={seven} left={left} now={now} />}
              </div>
            );
          })}
        </>
      )}
      <button
        type="button"
        onClick={() => runCommand("settings.open")}
        className="-mx-1 mt-0.5 flex h-8 items-center gap-2 rounded-md px-1 text-sm text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
      >
        <Settings aria-hidden className="size-4" />
        Settings
      </button>
    </footer>
  );
}
