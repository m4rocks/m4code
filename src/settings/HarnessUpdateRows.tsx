import { Download, RefreshCw, X } from "lucide-react";

import { HarnessLogo } from "@/components/HarnessLogo";
import { cn } from "@/lib/utils";
import type { HarnessUpdateState, UpdateCommand } from "@/protocol/UpdateState";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";

import {
  UPDATE_TONE_CLASS,
  cancelDeviceUpdate,
  checkDeviceUpdate,
  harnessStatusSummary,
  installDeviceUpdate,
  isActiveHarnessUpdate,
  primaryDeviceAction,
  primaryHarnessAction,
  runHarnessUpdateAction,
  type FleetDeviceUpdate,
} from "./fleetUpdates";

/**
 * The ONE mutually-exclusive action control for a device's m4code app update state: Update / Restart and update /
 * Cancel / Retry / Check, or a spinner while checking or installing. Shared by Settings → Updates and the compact
 * TopBar popover so button styling, copy and wiring never drift.
 */
export function DeviceUpdateAction({
  device,
  isBusy,
  run,
  compact = false,
  allowIdleCheck = false,
  emphasis = "primary",
}: {
  device: FleetDeviceUpdate;
  isBusy: (key: string) => boolean;
  run: (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
  compact?: boolean;
  /** When false (default), idle "check" is omitted because the device header or fleet bar already offers Check. */
  allowIdleCheck?: boolean;
  /** Use "secondary" when a fleet-level Update all primary CTA is already visible so only one solid primary button competes. */
  emphasis?: "primary" | "secondary";
}) {
  if (device.update.status === "checking" || device.update.status === "installing") {
    return <Spinner className="size-3.5 shrink-0 text-muted-foreground" />;
  }

  const action = primaryDeviceAction(device);
  if (action === null) return null;
  if (action === "check" && !allowIdleCheck && device.update.status !== "error") return null;

  const variant = compact
    ? "ghost"
    : action === "install" || action === "retry"
      ? emphasis === "primary" ? "default" : "secondary"
      : "outline";
  const size = compact ? "xs" : "sm";
  const buttonClass = compact
    ? cn("h-6 gap-1 px-1.5 text-xs", action !== "cancel" && action !== "check" && "text-info", action === "check" && "text-muted-foreground")
    : "h-7 gap-1.5 px-2.5 text-xs";
  const iconClass = compact ? "size-3" : "size-3.5";

  if (action === "install" || action === "retry") {
    const key = `install:${device.hostId}`;
    const busy = isBusy(key);
    const label = action === "retry" ? "Retry" : "Update";
    return (
      <Button
        type="button"
        size={size}
        variant={variant}
        disabled={busy}
        onClick={() => void run(key, () => installDeviceUpdate(device))}
        className={buttonClass}
        aria-label={`${label} m4code on ${device.hostName}`}
      >
        {busy ? <Spinner className={iconClass} /> : action === "retry" ? <RefreshCw className={iconClass} /> : <Download className={iconClass} />}
        {label}
      </Button>
    );
  }

  if (action === "cancel") {
    const key = `cancel:${device.hostId}`;
    const busy = isBusy(key);
    return (
      <Button
        type="button"
        size={size}
        variant={variant}
        disabled={busy}
        onClick={() => void run(key, () => cancelDeviceUpdate(device))}
        className={buttonClass}
        aria-label={`Cancel m4code update on ${device.hostName}`}
      >
        {busy ? <Spinner className={iconClass} /> : <X className={iconClass} />}
        Cancel
      </Button>
    );
  }

  const key = `check:${device.hostId}`;
  const busy = isBusy(key);
  const label = device.update.status === "error" ? "Retry" : "Check";
  return (
    <Button
      type="button"
      size={size}
      variant={variant}
      disabled={busy}
      onClick={() => void run(key, () => checkDeviceUpdate(device))}
      className={buttonClass}
      aria-label={`${label} m4code on ${device.hostName}`}
    >
      {busy ? <Spinner className={iconClass} /> : <RefreshCw className={iconClass} />}
      {!compact && label}
    </Button>
  );
}

/**
 * The ONE mutually-exclusive action control for a harness update state: Update / Cancel / Retry, or a spinner
 * while checking or installing. Shared by `HarnessUpdateRows` (TopBar popover), Settings → Updates and
 * Settings → Agents so the button styling and wiring never drift.
 */
export function HarnessActionControl({
  device,
  harness,
  isBusy,
  run,
  compact = false,
  prominent = false,
}: {
  device: FleetDeviceUpdate;
  harness: HarnessUpdateState;
  isBusy: (key: string) => boolean;
  run: (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
  compact?: boolean;
  /** Full Settings → Updates row styling: secondary/outline buttons matching DeviceUpdateAction. */
  prominent?: boolean;
}) {
  const key = `harness:${device.hostId}:${harness.harness}`;
  const busy = isBusy(key);

  if (harness.status === "checking" || harness.status === "installing") {
    return <Spinner className="size-3.5 shrink-0 text-muted-foreground" />;
  }

  const action = primaryHarnessAction(device, harness);
  if (action === null) return null;

  const command: UpdateCommand = action === "cancel" ? "cancel" : "install";
  const onClick = () => void run(key, () => runHarnessUpdateAction(device, harness.harness, command));
  const variant = prominent ? (action === "cancel" ? "outline" : "secondary") : "ghost";
  const size = prominent ? "sm" : "xs";
  const iconClass = prominent ? "size-3.5" : "size-3";
  const className = prominent
    ? "h-7 gap-1.5 px-2.5 text-xs"
    : cn("h-6 gap-1 px-1.5 text-xs", compact && "h-5 px-1", action !== "cancel" && "text-info");

  const label = action === "install" ? "Update" : action === "retry" ? "Retry" : "Cancel";
  const ariaLabel =
    action === "cancel"
      ? `Cancel ${harness.name} update on ${device.hostName}`
      : `${label} ${harness.name} on ${device.hostName}`;

  return (
    <Button type="button" size={size} variant={variant} disabled={busy} onClick={onClick} className={className} aria-label={ariaLabel}>
      {busy ? (
        <Spinner className={iconClass} />
      ) : action === "install" ? (
        <Download className={iconClass} />
      ) : action === "retry" ? (
        <RefreshCw className={iconClass} />
      ) : (
        <X className={iconClass} />
      )}
      {label}
    </Button>
  );
}

/**
 * The coding-agent update sub-rows under one device in the compact TopBar popover. Only active states render —
 * "Up to date" and self-updating CLIs stay out of the popover clutter (Settings → Updates shows every agent).
 */
export function HarnessUpdateRows({
  device,
  harnesses,
  isBusy,
  run,
  compact = false,
}: {
  device: FleetDeviceUpdate;
  harnesses: readonly HarnessUpdateState[];
  isBusy: (key: string) => boolean;
  run: (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
  compact?: boolean;
}) {
  const active = harnesses.filter((h) => isActiveHarnessUpdate(h, device.reachable));
  if (active.length === 0) return null;

  return (
    <div className="mt-1.5 space-y-1.5 border-l border-border/60 pl-3">
      {active.map((h) => {
        const summary = harnessStatusSummary(h, device.reachable);

        return (
          <div key={h.harness} className="flex items-center gap-2">
            <HarnessLogo harness={h.harness} size={13} className="shrink-0" />
            <span className={cn("shrink-0 font-medium text-foreground/90", compact ? "text-[12px]" : "text-[12.5px]")}>
              {h.name}
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 break-words",
                compact ? "text-[11.5px]" : "text-[12px]",
                UPDATE_TONE_CLASS[summary.tone],
              )}
              title={summary.label}
            >
              {summary.label}
            </span>
            <HarnessActionControl device={device} harness={h} isBusy={isBusy} run={run} compact={compact} />
          </div>
        );
      })}
    </div>
  );
}
