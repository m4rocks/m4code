import { Download, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { DeviceIcon } from "@/components/DeviceIcon";
import { HarnessLogo } from "@/components/HarnessLogo";
import { M4codeLogo } from "@/components/M4codeLogo";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";

import { DeviceUpdateAction, HarnessActionControl } from "./HarnessUpdateRows";
import {
  UPDATE_TONE_CLASS,
  canCheckDeviceAll,
  checkAllFleetUpdates,
  checkDeviceAllUpdates,
  fleetSummaryText,
  fleetUpdateCounts,
  harnessStatusSummary,
  installAllFleetUpdates,
  updateStatusSummary,
  useFleetUpdates,
  usePendingActions,
  type FleetDeviceUpdate,
} from "./fleetUpdates";
import { DeviceScopeSelect, FlagRow, SettingRow, SettingsSection, SettingsToolbar, type DeviceScope } from "./rows";

/**
 * Settings → Updates: the single place to inspect and manage m4code and coding-agent updates across all connected
 * devices, plus the automatic-check schedule.
 */
export function UpdatesSection(scope: DeviceScope & { devices?: FleetDeviceUpdate[] }) {
  if (scope.devices !== undefined) return <UpdatesSectionInner {...scope} devices={scope.devices} />;
  return <UpdatesSectionWithFleet {...scope} />;
}

function UpdatesSectionWithFleet(scope: DeviceScope) {
  const devices = useFleetUpdates();
  return <UpdatesSectionInner {...scope} devices={devices} />;
}

function UpdatesSectionInner({ devices, ...scope }: DeviceScope & { devices: FleetDeviceUpdate[] }) {
  const { envs, hostId } = scope;
  const environments = useAppStore((s) => s.environments);
  const primaryHostId = useAppStore((s) => s.primaryHostId);
  const counts = fleetUpdateCounts(devices);
  const { isBusy, run } = usePendingActions();

  const scopedEnv = hostId !== null ? environments[hostId] : (primaryHostId !== null ? environments[primaryHostId] : envs[0]);
  const summaryText = fleetSummaryText(counts, devices);
  const summaryTone =
    counts.readyCount > 0 || counts.installingCount > 0
      ? "text-info"
      : counts.waitingCount > 0
        ? "text-warning"
        : counts.errorCount > 0
          ? "text-destructive"
          : "text-muted-foreground";

  const runFleetCheck = () => {
    void run("fleet-check", () =>
      checkAllFleetUpdates(devices, environments, primaryHostId).then((results) => {
        const ok = Object.values(results).filter((r) => r.ok).length;
        if (ok > 0 && Object.keys(results).length === ok) {
          toast.success(`Checked ${ok} device${ok === 1 ? "" : "s"}`);
        }
      }),
    );
  };

  const runFleetInstall = () => {
    void run("fleet-install", () => installAllFleetUpdates(devices, environments, primaryHostId));
  };

  const runDeviceCheck = (device: FleetDeviceUpdate) => {
    void run(`check-device:${device.hostId}`, () => checkDeviceAllUpdates(device));
  };

  return (
    <div>
      <SettingsToolbar>
        <span className={cn("text-2sm font-medium", summaryTone)}>{summaryText}</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {counts.checkableCount >= 1 && (
            <Button
              type="button"
              size="compact"
              variant="secondary"
              disabled={isBusy("fleet-check")}
              onClick={runFleetCheck}
            >
              {isBusy("fleet-check") ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden className="size-3.5" />}
              {devices.length >= 2 ? "Check all" : "Check for updates"}
            </Button>
          )}
          {counts.readyCount >= 2 && (
            <Button
              type="button"
              size="compact"
              disabled={isBusy("fleet-install")}
              onClick={runFleetInstall}
            >
              {isBusy("fleet-install") ? <Spinner className="size-3.5" /> : <Download aria-hidden className="size-3.5" />}
              Update all ({counts.readyCount})
            </Button>
          )}
        </div>
      </SettingsToolbar>

      {devices.length === 0 ? (
        <SettingsSection title="Devices">
          <p className="px-4 py-3 text-2sm text-muted-foreground">No connected devices yet.</p>
        </SettingsSection>
      ) : (
        devices.map((device) => {
          const appSummary = updateStatusSummary(device.update, device.reachable);
          const appHint =
            device.reachable && device.update.status === "ready"
              ? device.autoResumeOnStartup === true
                ? "Resumes active sessions after restart"
                : device.autoResumeOnStartup === false
                  ? "Restarts once active sessions finish"
                  : null
              : null;
          const canCheck = canCheckDeviceAll(device);
          const checkingDevice = isBusy(`check-device:${device.hostId}`);
          const footnote = !device.reachable
            ? "Reconnect this device to check or install updates."
            : device.harnesses.length === 0 && device.update.checkedAt === null
              ? "Check for updates to see installed coding agents."
              : undefined;

          return (
            <SettingsSection
              key={device.hostId}
              title={
                <span className="flex flex-wrap items-center gap-1.5">
                  <DeviceIcon hostId={device.hostId} name={device.hostName} className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="text-foreground">{device.hostName}</span>
                  {device.isLocal && (
                    <Badge variant="secondary" className="h-4 px-1.5 text-2xs font-normal">
                      this computer
                    </Badge>
                  )}
                  {!device.reachable && (
                    <Badge variant="secondary" className="h-4 px-1.5 text-2xs font-normal text-muted-foreground">
                      Offline
                    </Badge>
                  )}
                </span>
              }
              action={
                devices.length >= 2 && canCheck ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    disabled={checkingDevice}
                    onClick={() => runDeviceCheck(device)}
                    aria-label={`Check ${device.hostName} for updates`}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {checkingDevice ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden />}
                    Check
                  </Button>
                ) : undefined
              }
              footnote={footnote}
            >
              <SettingRow
                className="flex-nowrap [&>div:first-child]:basis-0 [&>div:last-child]:shrink-0"
                label={
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="flex w-5 shrink-0 items-center justify-center">
                      <M4codeLogo className="text-foreground" />
                    </span>
                    <span className="whitespace-nowrap">m4code</span>
                    {device.update.version && (
                      <span className="whitespace-nowrap text-xs font-normal tabular-nums text-subtle-foreground">
                        v{device.update.version}
                      </span>
                    )}
                  </span>
                }
                description={
                  <span className={cn("block", UPDATE_TONE_CLASS[appSummary.tone])}>
                    {appSummary.label}
                    {appHint ? <span className="text-muted-foreground"> · {appHint}</span> : null}
                  </span>
                }
                control={
                  <DeviceUpdateAction
                    device={device}
                    isBusy={isBusy}
                    run={run}
                    emphasis={counts.readyCount >= 2 ? "secondary" : "primary"}
                  />
                }
              />
              {device.harnesses.map((h) => {
                const hSummary = harnessStatusSummary(h, device.reachable);
                // The label already shows `h.current`, so avoid repeating it in `2.1.4 → 2.2.0` on ready rows.
                const description =
                  device.reachable && h.status === "ready" && h.latest
                    ? `${h.latest} available`
                    : hSummary.label;
                return (
                  <SettingRow
                    key={h.harness}
                    className="flex-nowrap [&>div:first-child]:basis-0 [&>div:last-child]:shrink-0"
                    label={
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="flex w-5 shrink-0 items-center justify-center">
                          <HarnessLogo harness={h.harness} size={14} className="shrink-0" />
                        </span>
                        <span className="whitespace-nowrap">{h.name}</span>
                        {h.current && (
                          <span className="whitespace-nowrap text-xs font-normal tabular-nums text-subtle-foreground">
                            {h.current}
                          </span>
                        )}
                      </span>
                    }
                    description={<span className={cn("block", UPDATE_TONE_CLASS[hSummary.tone])}>{description}</span>}
                    control={<HarnessActionControl device={device} harness={h} isBusy={isBusy} run={run} prominent />}
                  />
                );
              })}
            </SettingsSection>
          );
        })
      )}

      {scopedEnv !== undefined && (
        <SettingsSection title="Preferences">
          <FlagRow
            settings={scopedEnv.settings}
            path="auto_update"
            hostId={scopedEnv.id}
            fallback={true}
            disabled={scopedEnv.status !== "open"}
            label="Automatic checks"
            description={
              devices.length > 1 && envs.length === 1
                ? `The desktop app on ${scopedEnv.name} checks m4code and installed coding agents every six hours. You choose when to install.`
                : "The desktop app checks m4code and installed coding agents every six hours. You choose when to install."
            }
            beside={<DeviceScopeSelect {...scope} ariaLabel="Device for automatic update checks" />}
          />
        </SettingsSection>
      )}
    </div>
  );
}
