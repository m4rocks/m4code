import { Settings } from "lucide-react";

import { formatResetIn } from "@/context/format.logic";
import { harnessLabel } from "@/context/session.logic";
import { windowFraction } from "@/context/usage.logic";
import { useNow } from "@/context/useNow";
import { cn } from "@/lib/utils";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { useAppStore } from "@/runtime/store";
import { settingChoice } from "@/settings/settings.logic";

import { runCommand } from "./commands";

/**
 * The foot of the sessions sidebar, as the old app had it: each harness's usage windows as thin bars, the share used
 * (or left, as Settings says) and when the window resets, then the way into Settings.
 */

function byHarness(windows: UsageWindow[]): Array<[UsageWindow["harness"], UsageWindow[]]> {
  const groups = new Map<UsageWindow["harness"], UsageWindow[]>();
  for (const window of windows) groups.set(window.harness, [...(groups.get(window.harness) ?? []), window]);
  return [...groups.entries()];
}

function Bar({ window, left, now }: { window: UsageWindow; left: boolean; now: number }) {
  const used = windowFraction(window.usedPct);
  const fill = left ? 1 - used : used;
  const reset = formatResetIn(window.resetsAt, now);
  const hot = used >= 0.8;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1" title={`${window.label}${reset ? `, resets in ${reset}` : ""}`}>
      <div className="h-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full", hot ? "bg-warning" : "bg-foreground/60")}
          style={{ width: `${Math.round(fill * 100)}%` }}
        />
      </div>
      <div className="flex items-baseline gap-1 text-[10px] tabular-nums text-subtle-foreground">
        <span className="truncate">{window.label}</span>
        <span className="ms-auto shrink-0">{window.usedPct === null ? "—" : `${Math.round(fill * 100)}%`}</span>
      </div>
    </div>
  );
}

export function UsageFooter() {
  const windows = useAppStore((state) => state.usage);
  const settings = useAppStore((state) => state.settings);
  const left = settingChoice(settings, "usage_display", ["used", "left"] as const, "used") === "left";
  const now = useNow();

  return (
    <footer className="flex shrink-0 flex-col gap-2 border-t px-3 pt-2.5 pb-2">
      {byHarness(windows).map(([harness, group]) => (
        <div key={harness} className="flex items-start gap-2">
          <span className="w-14 shrink-0 truncate pt-[1px] text-[11px] text-muted-foreground">{harnessLabel(harness)}</span>
          {group.slice(0, 2).map((window) => (
            <Bar key={window.id} window={window} left={left} now={now} />
          ))}
        </div>
      ))}
      <button
        type="button"
        onClick={() => runCommand("settings.open")}
        className="-mx-1 flex h-8 items-center gap-2 rounded-md px-1 text-sm text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
      >
        <Settings aria-hidden className="size-4" />
        Settings
      </button>
    </footer>
  );
}
