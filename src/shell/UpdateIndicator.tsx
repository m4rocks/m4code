import { ArrowUpCircle, Clock, Download, Loader2, TriangleAlert } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

import { DeviceUpdateAction, HarnessUpdateRows } from "@/settings/HarnessUpdateRows";
import {
  UPDATE_TONE_CLASS,
  fleetSummaryText,
  fleetUpdateCounts,
  installAllFleetUpdates,
  isActiveAppUpdate,
  isActiveDeviceUpdate,
  updateStatusSummary,
  useFleetUpdates,
  usePendingActions,
  type FleetDeviceUpdate,
} from "@/settings/fleetUpdates";
import { Spinner } from "@/ui/spinner";
import { runCommand } from "./commands/registry";

/**
 * The sessions panel's compact update indicator: appears only when some device has an active app or coding-agent
 * update, and opens a focused popover listing only active updates with one-click actions and a link to
 * Settings → Updates. On a phone the popover becomes a bottom drawer. Sits beside Settings in the sidebar on
 * desktop, beside the usage button in the phone's sessions header.
 * Priority: ready updates first, then installing, then waiting, then errors.
 */
export function UpdateIndicator({ narrow }: { narrow: boolean }) {
  const devices = useFleetUpdates();
  const counts = fleetUpdateCounts(devices);
  const { isBusy, run } = usePendingActions();
  const [open, setOpen] = useState(false);

  // Checking-only activity stays quiet in the TopBar trigger until a check finishes with an update, error, or
  // install; once the popover is open for another active update, in-flight checks still render inside it.
  const hasReady = counts.readyCount > 0;
  const hasInstalling = counts.installingCount > 0;
  const hasWaiting = counts.waitingCount > 0;
  const hasError = counts.errorCount > 0;
  if (!hasReady && !hasInstalling && !hasWaiting && !hasError) return null;

  const label = hasReady
    ? counts.readyCount === 1 ? "1 update" : `${counts.readyCount} updates`
    : hasInstalling
      ? "Updating…"
      : hasWaiting
        ? "Waiting for idle"
        : "Update failed";

  const ariaParts: string[] = [];
  if (hasReady) ariaParts.push(`${counts.readyCount} update${counts.readyCount === 1 ? "" : "s"} ready`);
  if (hasInstalling) ariaParts.push("updating");
  if (hasWaiting) ariaParts.push(`${counts.waitingCount} waiting for idle`);
  if (hasError && !hasReady && !hasInstalling && !hasWaiting) ariaParts.push(`${counts.errorCount} failed`);
  const ariaLabel = ariaParts.join(", ");

  const Icon = hasReady ? ArrowUpCircle : hasInstalling ? Loader2 : hasWaiting ? Clock : TriangleAlert;
  const iconClass =
    hasError && !hasReady && !hasInstalling && !hasWaiting
      ? "text-destructive"
      : hasWaiting && !hasReady && !hasInstalling
        ? "text-warning"
        : "text-info";

  const activeDevices = devices.filter(isActiveDeviceUpdate);

  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size={narrow ? "icon-compact" : "compact"}
      className={cn("no-drag relative", iconClass, "hover:opacity-80", !narrow && "gap-1 px-2 text-xs")}
      aria-label={ariaLabel}
      title={ariaLabel}
    >
      <Icon className={cn(narrow ? "size-4" : "size-3.5", hasInstalling && !hasReady && "animate-[spin-smooth_0.8s_linear_infinite]")} />
      {narrow ? (
        hasReady ? (
          <span className="absolute -right-0.5 -top-0.5 grid min-w-3.5 place-items-center rounded-full bg-info px-0.5 text-2xs font-semibold leading-3.5 text-info-foreground">
            {counts.readyCount}
          </span>
        ) : (
          <span className={cn(
            "absolute -right-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
            hasInstalling ? "bg-info" : hasError && !hasWaiting ? "bg-destructive" : "bg-warning",
          )} />
        )
      ) : (
        // Geist sits high in its line box; trimmed to the capitals, the label centers on the icon.
        <span className="[text-box:trim-both_cap_alphabetic]">{label}</span>
      )}
    </Button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" className="w-[340px] p-0">
        <div className="flex items-center justify-between gap-2 border-b px-3 py-2.5">
          <span className="text-2sm font-medium text-foreground">Updates</span>
          {counts.readyCount >= 2 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={isBusy("install-all")}
              onClick={() =>
                void run("install-all", () => {
                  const { environments, primaryHostId } = useAppStore.getState();
                  return installAllFleetUpdates(devices, environments, primaryHostId);
                })
              }
              className="text-info"
            >
              {isBusy("install-all") ? <Spinner className="size-3" /> : <Download className="size-3" />}
              Update all ({counts.readyCount})
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">{fleetSummaryText(counts, devices)}</span>
          )}
        </div>
        <div className="max-h-72 divide-y divide-border/40 overflow-y-auto">
          {activeDevices.map((device) => (
            <ActiveDeviceRow
              key={device.hostId}
              device={device}
              isBusy={isBusy}
              run={run}
            />
          ))}
        </div>
        <div className="border-t px-3 py-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="w-full text-muted-foreground hover:text-foreground"
            onClick={() => {
              setOpen(false);
              runCommand("settings.updates");
            }}
          >
            Manage updates
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ActiveDeviceRow({
  device,
  isBusy,
  run,
}: {
  device: FleetDeviceUpdate;
  isBusy: (key: string) => boolean;
  run: (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
}) {
  const appActive = isActiveAppUpdate(device.update, device.reachable);
  const summary = appActive ? updateStatusSummary(device.update, device.reachable) : null;
  const version = device.update.version;

  return (
    <div className="px-3 py-2.5">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-2sm font-medium text-foreground">{device.hostName}</span>
            {appActive && version && <span className="shrink-0 text-2xs text-subtle-foreground">v{version}</span>}
          </div>
          {summary && (
            <div className={cn("mt-0.5 break-words text-xs", UPDATE_TONE_CLASS[summary.tone])} title={summary.label}>
              {summary.label}
            </div>
          )}
        </div>
        {appActive && (
          <div className="flex shrink-0 items-center gap-1">
            <DeviceUpdateAction device={device} isBusy={isBusy} run={run} compact />
          </div>
        )}
      </div>
      <HarnessUpdateRows device={device} harnesses={device.harnesses} isBusy={isBusy} run={run} compact />
    </div>
  );
}
