import { lazy, Suspense, useEffect, useState } from "react";
import { toast } from "sonner";
import { create } from "zustand";

import { HarnessLogo } from "@/components/HarnessLogo";
import type { HarnessTerminalAction } from "@/components/HarnessTerminalDialog";
import { messageOf } from "@/lib/errors";
import { usePlatform } from "@/platform/usePlatform";
import type { Harness } from "@/protocol/Harness";
import { call } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingsSection } from "./rows";
import { settingFlag } from "./settings.logic";
import { writeSetting } from "./writer";

const HarnessTerminalDialog = lazy(() =>
  import("@/components/HarnessTerminalDialog").then((m) => ({ default: m.HarnessTerminalDialog })),
);

interface Versions {
  current: string | null;
  latest: string | null;
  command: string | null;
}

interface Report {
  checking: boolean;
  app?: string | null;
  error?: string;
  agents: Partial<Record<Harness, Versions | null | string>>;
}

const useReports = create<Record<string, Report>>(() => ({}));

export function upgradeAvailable({ current, latest }: Versions) {
  const stable = /^\d+\.\d+\.\d+$/;
  return current !== null && latest !== null && stable.test(current) && stable.test(latest)
    && latest.localeCompare(current, "en", { numeric: true }) > 0;
}

async function check(id: string, desktop?: () => Promise<string | null>) {
  const env = useAppStore.getState().environments[id];
  if (!env || env.status !== "open" || useReports.getState()[id]?.checking) return;
  const result: Report = { checking: true, agents: {} };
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

export function useUpdateChecks(open: () => void) {
  const platform = usePlatform();
  const id = useAppStore((s) => s.primaryHostId);
  const automatic = useAppStore((s) => settingFlag(s.settings, "auto_update", true));
  const connected = useAppStore((s) => s.status === "open");
  useEffect(() => {
    if (!platform?.checkUpdate || !id || !automatic || !connected) return;
    let active = true;
    const run = async () => {
      const result = await check(id, platform.checkUpdate);
      if (!active || !result) return;
      if (result.app || Object.values(result.agents).some((v) => v && typeof v !== "string" && upgradeAvailable(v))) {
        toast("Updates available", {
          id: "updates", duration: 15000,
          action: { label: "Review", onClick: open },
        });
      }
    };
    const first = setTimeout(run, 15000);
    const interval = setInterval(run, 6 * 60 * 60 * 1000);
    return () => {
      active = false;
      clearTimeout(first);
      clearInterval(interval);
    };
  }, [platform, id, automatic, connected, open]);
}

export function UpdatesSection({ hostId }: { hostId: string | null }) {
  const platform = usePlatform();
  const primary = useAppStore((s) => s.primaryHostId);
  const env = useAppStore((s) => hostId ? s.environments[hostId] : undefined);
  const report = useReports((s) => hostId ? s[hostId] : undefined);
  const [action, setAction] = useState<HarnessTerminalAction | null>(null);
  const [installing, setInstalling] = useState(false);
  if (!env || env.status !== "open") return <p className="px-6 text-sm">Connect to this device to check for updates.</p>;
  const desktop = primary === hostId ? platform?.checkUpdate : undefined;
  const run = () => void check(env.id, desktop);
  const automatic = settingFlag(env.settings, "auto_update", true);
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
    <>
      <SettingsSection title="Software" action={
        <Button size="sm" onClick={run} disabled={report?.checking || installing || !!action}>
          {report?.checking ? "Checking..." : "Check for updates"}
        </Button>
      }>
        <SettingRow className="md:py-2" label={`m4code ${env.welcome?.host.version ?? ""}`}
          description={!desktop ? "Open the desktop app on this device to update m4code."
            : report?.error ?? (report?.app ? `${report.app} is ready. Finish active sessions before restarting.`
              : report?.app === null ? "Up to date" : "Check for a signed desktop release.")}
          control={desktop && report?.app && <Button size="sm" disabled={installing || !!action} onClick={restart}>Restart and update</Button>}
        />
        <SettingRow className="md:py-2" label="Automatic checks" description="The desktop app checks every six hours. You choose when to install."
          control={<Switch aria-label="Automatic checks" checked={automatic}
            onCheckedChange={(next) => writeSetting("auto_update", next, env.id)} />}
        />
      </SettingsSection>
      <SettingsSection title="Coding agents">
        {env.harnesses.map(({ harness, name }) => {
          const info = report?.agents[harness];
          const versions = typeof info === "object" ? info : null;
          const available = versions && upgradeAvailable(versions);
          const status = typeof info === "string" ? info : info === null ? "Not installed"
            : !info ? report?.checking ? "Checking..." : "Not checked"
            : !info.current || !info.latest ? `${info.current ?? "Unknown version"} \u00b7 check failed`
            : info.current === info.latest ? `${info.current} \u00b7 up to date`
            : `${info.current} \u00b7 latest ${info.latest}`;
          return (
            <SettingRow key={harness} className="md:py-2" label={
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <HarnessLogo harness={harness} size={15} />
                {name}
                <span className="text-xs text-subtle-foreground tabular-nums">{status}</span>
              </span>
            }
              control={available && versions.command && <Button size="sm" variant="outline" disabled={report?.checking || installing}
                onClick={() => setAction({ harness, name, kind: "update" })}>Update</Button>}
            >
              {available && <code className="mt-1 block pl-6 text-xs break-all text-muted-foreground">{versions.command ?? "Update with your original installer"}</code>}
            </SettingRow>
          );
        })}
      </SettingsSection>
      {action && <Suspense fallback={null}>
        <HarnessTerminalDialog action={action} hostId={env.id} onClose={() => setAction(null)} onFinished={run} />
      </Suspense>}
    </>
  );
}
