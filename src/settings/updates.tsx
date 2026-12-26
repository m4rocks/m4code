import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { create } from "zustand";

import { messageOf } from "@/lib/errors";
import { usePlatform } from "@/platform/usePlatform";
import type { Harness } from "@/protocol/Harness";
import { api, call } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";

import {
  cancelDeviceUpdate,
  checkDeviceUpdate,
  installDeviceUpdate,
  isReadyToInstall,
  useFleetUpdates,
} from "./fleetUpdates";
import { SettingRow, SettingsSection, SwitchRow } from "./rows";
import { settingFlag } from "./settings.logic";
import { writeSetting } from "./writer";

export interface Versions {
  current: string | null;
  latest: string | null;
  command: string | null;
  /** The CLI self-updates in the background, so m4code offers no install command for it. */
  selfUpdates?: boolean;
}

/** One host's last check: m4code itself (desktop only) and each coding agent, kept across visits to Settings. */
interface Report {
  checking: boolean;
  app?: string | null;
  error?: string;
  agents: Partial<Record<Harness, Versions | null | string>>;
}

const useReports = create<Record<string, Report>>(() => ({}));

export function useUpdateReport(hostId: string | null | undefined): Report | undefined {
  return useReports((s) => (hostId ? s[hostId] : undefined));
}

/** Whether `next` is a later release than `version`; a prerelease on either side is not compared. */
function newerVersion(version: string, next: string) {
  const stable = /^\d+\.\d+\.\d+$/;
  return stable.test(version) && stable.test(next) && next.localeCompare(version, "en", { numeric: true }) > 0;
}

export function upgradeAvailable({ current, latest }: Versions) {
  return current !== null && latest !== null && newerVersion(current, latest);
}

/** An upgrade m4code can act on: a newer version and a command that installs it. */
export function installableUpdate(v: Versions | null | string | undefined): v is Versions {
  return !!v && typeof v !== "string" && upgradeAvailable(v) && v.command !== null;
}

/**
 * Check every coding agent on `id`, and m4code itself only when `includeApp` is explicitly set. The app check goes
 * through the host's desktop shell (`update.check`), not the local platform. A coding-agent-only check never
 * triggers an app download.
 */
export async function checkUpdates(id: string, options?: { includeApp?: boolean }) {
  const env = useAppStore.getState().environments[id];
  const previous = useReports.getState()[id];
  if (!env || env.status !== "open" || previous?.checking) return;
  const includeApp = options?.includeApp === true;
  const result: Report = includeApp
    ? { checking: true, agents: {} }
    : { checking: true, app: previous?.app, error: previous?.error, agents: {} };
  const publish = () => useReports.setState({ [id]: { ...result, agents: { ...result.agents } } });
  publish();
  const checks = env.harnesses.map(async ({ harness }) => {
    try {
      result.agents[harness] = await call<Versions | null>("harness.checkUpdate", { harness }, id);
    } catch (error) {
      result.agents[harness] = messageOf(error);
    }
    publish();
  });
  if (includeApp) {
    try {
      const state = await api.checkUpdate(id);
      result.app = state.availableVersion;
      result.error = state.error ?? undefined;
    } catch (error) {
      result.error = messageOf(error);
    }
    publish();
  }
  await Promise.all(checks);
  result.checking = false;
  useReports.setState({ [id]: result });
  return result;
}

/** What a harness row says about its version, and the update it offers when there is one. */
export function agentUpdate(report: Report | undefined, harness: Harness) {
  const info = report?.agents[harness];
  const versions = info !== null && typeof info === "object" ? info : null;
  const status = typeof info === "string" ? info : info === null ? null
    : !info ? report?.checking ? "Checking for updates..." : null
    : !info.current || !info.latest ? `${info.current ?? "Unknown version"} · update check failed`
    // Neither is newer: the same, or a build ahead of the published one.
    : info.current === info.latest || newerVersion(info.latest, info.current) ? `${info.current} · up to date`
    : `${info.current} · latest ${info.latest}${info.selfUpdates ? " · updates automatically in the background" : ""}`;
  return { status, update: versions && upgradeAvailable(versions) ? versions : null, checking: report?.checking === true };
}

/** The desktop app checks the primary host every six hours and offers the page that has something to install. */
export function useUpdateChecks(open: (page: "about" | "harnesses") => void) {
  const platform = usePlatform();
  const id = useAppStore((s) => s.primaryHostId);
  const automatic = useAppStore((s) => settingFlag(s.settings, "auto_update", true));
  const envOpen = useAppStore((s) => (s.primaryHostId ? s.environments[s.primaryHostId]?.status === "open" : false));
  const canUpdate = useAppStore((s) => (s.primaryHostId ? s.environments[s.primaryHostId]?.update?.canUpdate === true : false));
  const isDesktop = platform?.kind === "desktop";
  useEffect(() => {
    if (!isDesktop || !id || !automatic || !envOpen) return;
    let active = true;
    const run = async () => {
      const result = await checkUpdates(id, { includeApp: canUpdate });
      if (!active || !result) return;
      const agents = Object.values(result.agents).some(installableUpdate);
      if (result.app || agents) {
        toast("Updates available", {
          id: "updates", duration: 15000,
          action: { label: "Review", onClick: () => open(result.app ? "about" : "harnesses") },
        });
      }
    };
    const first = setTimeout(() => void run(), 15000);
    const interval = setInterval(() => void run(), 6 * 60 * 60 * 1000);
    return () => {
      active = false;
      clearTimeout(first);
      clearInterval(interval);
    };
  }, [isDesktop, id, automatic, envOpen, canUpdate, open]);
}

/** Checks `hostId` now, including m4code itself when the host can update. */
export function CheckUpdatesButton({ hostId, disabled }: {
  hostId: string;
  disabled?: boolean;
}) {
  const checking = useUpdateReport(hostId)?.checking === true;
  return (
    <Button size="sm" variant="outline" onClick={() => void checkUpdates(hostId)} disabled={checking || disabled}>
      {checking ? "Checking..." : "Check for updates"}
    </Button>
  );
}

/** Settings → About: m4code's own version on this host, and the signed desktop release that replaces it. */
export function AppUpdatesSection({ hostId }: { hostId: string }) {
  const env = useAppStore((s) => s.environments[hostId]);
  const fleet = useFleetUpdates();
  const device = fleet.find((d) => d.hostId === hostId);
  const hostName = env?.welcome?.host.hostName || env?.name || "the computer running this host";
  const autoResume = settingFlag(env?.settings ?? null, "auto_resume_on_startup", false);
  const [installing, setInstalling] = useState(false);
  const ready = env?.status === "open";
  const update = device?.update ?? env?.update ?? null;
  const reachable = device?.reachable ?? ready;
  const canUpdate = update?.canUpdate === true;
  const status = update?.status ?? "idle";

  const check = async () => {
    if (device) await checkDeviceUpdate(device);
    else await checkUpdates(hostId, { includeApp: true });
  };

  const restart = async () => {
    if (!device) return;
    setInstalling(true);
    try {
      await installDeviceUpdate(device);
    } catch (error) {
      toast.error(messageOf(error));
    } finally {
      setInstalling(false);
    }
  };

  const cancel = async () => {
    if (device) await cancelDeviceUpdate(device);
  };

  // State-specific description copy and the single right-aligned CTA for each state.
  // When the host is offline the last-known status still drives the CTA, but it is disabled.
  let description: string;
  let cta: ReactNode = null;

  if (!canUpdate) {
    description = `Open the installed desktop app on ${hostName} to update m4code.`;
  } else if (update === null) {
    description = "Check for a signed desktop release.";
  } else {
    switch (status) {
      case "ready": {
        const v = update.availableVersion ?? "";
        description = !reachable
          ? `${hostName} is offline.`
          : autoResume
            ? `v${v} is ready. Active sessions will resume after restart.`
            : `v${v} is ready. m4code will restart when active sessions finish.`;
        cta = (
          <Button size="sm" disabled={installing || !ready} onClick={() => void restart()}>
            {autoResume ? "Restart and update" : "Update"}
          </Button>
        );
        break;
      }
      case "waitingForIdle": {
        const n = Math.max(1, update.waitingSessions);
        description = !reachable
          ? `${hostName} is offline.`
          : `Waiting for ${n} session${n === 1 ? "" : "s"} to finish. m4code will update automatically.`;
        cta = (
          <Button size="sm" variant="outline" disabled={!ready} onClick={() => void cancel()}>
            Cancel update
          </Button>
        );
        break;
      }
      case "installing":
        description = !reachable ? `${hostName} is offline.` : "Installing update…";
        cta = <Button size="sm" disabled>Installing…</Button>;
        break;
      case "checking":
        description = !reachable ? `${hostName} is offline.` : "Checking for updates…";
        cta = <Button size="sm" variant="outline" disabled>Checking…</Button>;
        break;
      case "error":
        description = !reachable ? `${hostName} is offline.` : (update.error ?? "Update failed.");
        cta = isReadyToInstall(update) ? (
          <Button size="sm" disabled={installing || !ready} onClick={() => void restart()}>
            Retry
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={!ready} onClick={() => void check()}>
            Check for updates
          </Button>
        );
        break;
      default:
        if (!reachable) {
          description = `${hostName} is offline.`;
        } else if (update.checkedAt !== null) {
          description = "Up to date.";
        } else {
          description = "Check for a signed desktop release.";
        }
        cta = (
          <Button size="sm" variant="outline" disabled={!ready} onClick={() => void check()}>
            Check for updates
          </Button>
        );
        break;
    }
  }

  return (
    <SettingsSection title="Software">
      <SettingRow
        className="md:py-2"
        label={`m4code ${update?.version || env?.welcome?.host.version || ""}`}
        description={description}
        control={cta ?? undefined}
      />
      {canUpdate && (
        <SwitchRow
          className="md:py-2"
          label="Automatic checks"
          description="The desktop app checks m4code and your coding agents every six hours. You choose when to install."
          checked={settingFlag(env?.settings ?? null, "auto_update", true)}
          disabled={!ready}
          onChange={(next) => writeSetting("auto_update", next, hostId)}
        />
      )}
    </SettingsSection>
  );
}
