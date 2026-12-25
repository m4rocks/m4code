import { useEffect, useState } from "react";
import { toast } from "sonner";
import { create } from "zustand";

import { messageOf } from "@/lib/errors";
import { usePlatform } from "@/platform/usePlatform";
import type { Harness } from "@/protocol/Harness";
import { call } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";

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
 * Check every coding agent on `id`, and m4code itself when `desktop` is given. A check without `desktop` keeps the
 * last m4code answer, so the Harnesses page and About can each run their own.
 */
export async function checkUpdates(id: string, desktop?: () => Promise<string | null>) {
  const env = useAppStore.getState().environments[id];
  const previous = useReports.getState()[id];
  if (!env || env.status !== "open" || previous?.checking) return;
  const result: Report = desktop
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
  if (desktop) {
    try {
      result.app = await desktop();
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
  const connected = useAppStore((s) => s.status === "open");
  useEffect(() => {
    if (!platform?.checkUpdate || !id || !automatic || !connected) return;
    let active = true;
    const run = async () => {
      const result = await checkUpdates(id, platform.checkUpdate);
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
  }, [platform, id, automatic, connected, open]);
}

/** Checks `hostId` now; with `desktop`, m4code itself as well. */
export function CheckUpdatesButton({ hostId, desktop, disabled }: {
  hostId: string;
  desktop?: () => Promise<string | null>;
  disabled?: boolean;
}) {
  const checking = useUpdateReport(hostId)?.checking === true;
  return (
    <Button size="sm" variant="outline" onClick={() => void checkUpdates(hostId, desktop)} disabled={checking || disabled}>
      {checking ? "Checking..." : "Check for updates"}
    </Button>
  );
}

/** Settings → About: m4code's own version on this host, and the signed desktop release that replaces it. */
export function AppUpdatesSection({ hostId }: { hostId: string }) {
  const platform = usePlatform();
  const env = useAppStore((s) => s.environments[hostId]);
  const report = useUpdateReport(hostId);
  const hostName = env?.welcome?.host.hostName || env?.name || "the computer running this host";
  const autoResume = settingFlag(env?.settings ?? null, "auto_resume_on_startup", false);
  const [installing, setInstalling] = useState(false);
  const desktop = env?.isLocal ? platform?.checkUpdate : undefined;
  const ready = env?.status === "open";
  const restart = async () => {
    setInstalling(true);
    try {
      await platform?.installUpdate?.();
    } catch (error) {
      toast.error(messageOf(error));
      setInstalling(false);
    }
  };
  return (
    <SettingsSection title="Software" action={desktop && <CheckUpdatesButton hostId={hostId} desktop={desktop} disabled={installing || !ready} />}>
      <SettingRow className="md:py-2" label={`m4code ${env?.welcome?.host.version ?? ""}`}
        description={!desktop ? `Open the desktop app on ${hostName} to update m4code.`
          : report?.error ?? (report?.app ? `${report.app} is ready. ${autoResume ? "Active sessions will resume after restarting." : "Finish active sessions before restarting."}`
            : report?.app === null ? "Up to date" : "Check for a signed desktop release.")}
        control={desktop && report?.app && <Button size="sm" disabled={installing || !ready} onClick={() => void restart()}>Restart and update</Button>}
      />
      {desktop && (
        <SwitchRow className="md:py-2" label="Automatic checks"
          description="The desktop app checks m4code and your coding agents every six hours. You choose when to install."
          checked={settingFlag(env?.settings ?? null, "auto_update", true)}
          disabled={!ready}
          onChange={(next) => writeSetting("auto_update", next, hostId)}
        />
      )}
    </SettingsSection>
  );
}
