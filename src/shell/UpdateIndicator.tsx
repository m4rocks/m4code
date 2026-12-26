import { ArrowUpCircle, Clock, Download, Loader2, RefreshCw } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Spinner } from "@/ui/spinner";

import {
  UPDATE_TONE_CLASS,
  cancelDeviceUpdate,
  checkAllFleetUpdates,
  checkDeviceUpdate,
  fleetUpdateCounts,
  installAllFleetUpdates,
  installDeviceUpdate,
  primaryDeviceAction,
  updateStatusSummary,
  useFleetUpdates,
  usePendingActions,
  type FleetDeviceUpdate,
} from "@/settings/fleetUpdates";
import { runCommand } from "./commands/registry";

/** Sort rank for popover rows: actionable/active first, then idle, then unavailable/offline last. */
function rowPriority(d: FleetDeviceUpdate): number {
  if (!d.reachable || !d.update.canUpdate) return 2;
  switch (d.update.status) {
    case "ready":
    case "installing":
    case "waitingForIdle":
    case "checking":
    case "error":
      return 0;
    default:
      return 1;
  }
}

/**
 * The TopBar's fleet update indicator: a compact button that appears only when some device has an update ready,
 * waiting or installing, and opens a popover listing every device with its live status and per-device actions.
 * Ready updates take priority over installing, which takes priority over waiting.
 */
export function UpdateIndicator({ narrow }: { narrow: boolean }) {
  const devices = useFleetUpdates();
  const environments = useAppStore((s) => s.environments);
  const primaryHostId = useAppStore((s) => s.primaryHostId);
  const counts = fleetUpdateCounts(devices);
  const { isBusy, run } = usePendingActions();
  const [open, setOpen] = useState(false);

  const hasReady = counts.readyCount > 0;
  const hasInstalling = counts.installingCount > 0;
  const hasWaiting = counts.waitingCount > 0;
  if (!hasReady && !hasInstalling && !hasWaiting) return null;

  // Priority: ready updates first, then installing, then waiting.
  const label = hasReady
    ? counts.readyCount === 1 ? "1 update" : `${counts.readyCount} updates`
    : hasInstalling
      ? "Updating…"
      : "Waiting for idle";

  const ariaParts: string[] = [];
  if (hasReady) ariaParts.push(`${counts.readyCount} update${counts.readyCount === 1 ? "" : "s"} ready`);
  if (hasInstalling) ariaParts.push("updating");
  if (hasWaiting) ariaParts.push(`${counts.waitingCount} waiting for idle`);
  const ariaLabel = ariaParts.join(", ");

  const Icon = hasReady ? ArrowUpCircle : hasInstalling ? Loader2 : Clock;
  const iconClass = hasWaiting && !hasReady && !hasInstalling ? "text-warning" : "text-info";

  const sortedDevices = [...devices].sort((a, b) => rowPriority(a) - rowPriority(b));
  const showFleetButtons = counts.readyCount >= 2 || counts.checkableCount >= 2;

  const summaryParts: string[] = [];
  if (hasReady) summaryParts.push(`${counts.readyCount} ready`);
  if (hasWaiting) summaryParts.push(`${counts.waitingCount} waiting`);
  if (hasInstalling) summaryParts.push(`${counts.installingCount} updating`);

  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size={narrow ? "icon-xs" : "sm"}
      className={cn("no-drag relative", iconClass, "hover:opacity-80", narrow ? "size-7" : "h-7 gap-1 px-2 text-xs")}
      aria-label={ariaLabel}
      title={ariaLabel}
    >
      <Icon className={cn(narrow ? "size-[17px]" : "size-[14px]", hasInstalling && !hasReady && "animate-spin")} />
      {narrow ? (
        hasReady ? (
          <span className="absolute -right-0.5 -top-0.5 grid min-w-3.5 place-items-center rounded-full bg-info px-0.5 text-[9px] font-semibold leading-3.5 text-info-foreground">
            {counts.readyCount}
          </span>
        ) : (
          <span className={cn(
            "absolute -right-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
            hasInstalling ? "bg-info" : "bg-warning",
          )} />
        )
      ) : (
        <span>{label}</span>
      )}
    </Button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" className="w-[352px] p-0">
        <div className="flex items-center justify-between gap-2 border-b px-4 py-2.5">
          <span className="text-[13px] font-medium text-foreground">Updates</span>
          {showFleetButtons ? (
            <div className="flex items-center gap-1">
              {counts.checkableCount >= 2 && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={isBusy("check-all")}
                  onClick={() => void run("check-all", () => checkAllFleetUpdates(devices, environments, primaryHostId))}
                  className="h-6 gap-1 px-1.5 text-xs text-muted-foreground"
                >
                  {isBusy("check-all") ? <Spinner className="size-3" /> : <RefreshCw className="size-3" />}
                  Check all
                </Button>
              )}
              {counts.readyCount >= 2 && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={isBusy("install-all")}
                  onClick={() => void run("install-all", () => installAllFleetUpdates(devices, environments, primaryHostId))}
                  className="h-6 gap-1 px-1.5 text-xs text-info"
                >
                  {isBusy("install-all") ? <Spinner className="size-3" /> : <Download className="size-3" />}
                  Update all ({counts.readyCount})
                </Button>
              )}
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">{summaryParts.join(" · ")}</span>
          )}
        </div>
        <div className="max-h-72 overflow-y-auto">
          {sortedDevices.map((device) => (
            <DeviceRow
              key={device.hostId}
              device={device}
              isBusy={isBusy}
              onCheck={() => void run(`check:${device.hostId}`, () => checkDeviceUpdate(device))}
              onInstall={() => void run(`install:${device.hostId}`, () => installDeviceUpdate(device))}
              onCancel={() => void run(`cancel:${device.hostId}`, () => cancelDeviceUpdate(device))}
            />
          ))}
        </div>
        <div className="border-t px-4 py-2.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-6 w-full justify-center text-xs text-muted-foreground"
            onClick={() => {
              setOpen(false);
              runCommand("settings.devices");
            }}
          >
            Manage devices
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function DeviceRow({
  device,
  isBusy,
  onCheck,
  onInstall,
  onCancel,
}: {
  device: FleetDeviceUpdate;
  isBusy: (key: string) => boolean;
  onCheck: () => void;
  onInstall: () => void;
  onCancel: () => void;
}) {
  const summary = updateStatusSummary(device.update, device.reachable);
  const version = device.update.version;
  const action = primaryDeviceAction(device);
  const isPending = device.update.status === "checking" || device.update.status === "installing";

  return (
    <div className="flex items-center gap-2 px-4 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-[13px] font-medium text-foreground">{device.hostName}</span>
          {version && <span className="shrink-0 text-[11px] text-subtle-foreground">v{version}</span>}
        </div>
        <div className={cn("mt-0.5 text-[12px]", UPDATE_TONE_CLASS[summary.tone])}>{summary.label}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {isPending ? (
          <Spinner className="size-3.5 text-muted-foreground" />
        ) : action === "install" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={isBusy(`install:${device.hostId}`)}
            onClick={onInstall}
            className="h-6 gap-1 px-1.5 text-xs text-info"
          >
            {isBusy(`install:${device.hostId}`) ? <Spinner className="size-3" /> : <Download className="size-3" />}
            Update
          </Button>
        ) : action === "retry" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={isBusy(`install:${device.hostId}`)}
            onClick={onInstall}
            className="h-6 gap-1 px-1.5 text-xs text-info"
          >
            {isBusy(`install:${device.hostId}`) ? <Spinner className="size-3" /> : <RefreshCw className="size-3" />}
            Retry
          </Button>
        ) : action === "cancel" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={isBusy(`cancel:${device.hostId}`)}
            onClick={onCancel}
            className="h-6 px-1.5 text-xs"
          >
            {isBusy(`cancel:${device.hostId}`) ? <Spinner className="size-3" /> : null}
            Cancel
          </Button>
        ) : action === "check" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={isBusy(`check:${device.hostId}`)}
            onClick={onCheck}
            className="h-6 px-1.5 text-xs text-muted-foreground"
            aria-label={`Check ${device.hostName}`}
          >
            {isBusy(`check:${device.hostId}`) ? <Spinner className="size-3" /> : <RefreshCw className="size-3" />}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
