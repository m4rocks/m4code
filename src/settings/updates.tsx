import { useEffect } from "react";
import { toast } from "sonner";
import { create } from "zustand";

import { messageOf } from "@/lib/errors";
import { usePlatform } from "@/platform/usePlatform";
import type { Harness } from "@/protocol/Harness";
import type { HarnessUpdateState } from "@/protocol/UpdateState";
import { api, call } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";

import {
  harnessStatusSummary,
  isHarnessReadyToInstall,
  newerStableVersion,
  supportsHarnessUpdates,
  type UpdateTone,
} from "./fleetUpdates";
import { settingFlag } from "./settings.logic";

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

export function upgradeAvailable({ current, latest }: Versions) {
  return current !== null && latest !== null && newerStableVersion(current, latest);
}

/** An upgrade m4code can act on: a newer version and a command that installs it. Self-updating CLIs never qualify. */
export function installableUpdate(v: Versions | null | string | undefined): v is Versions {
  return !!v && typeof v !== "string" && upgradeAvailable(v) && v.command !== null && !v.selfUpdates;
}

/**
 * Check every coding agent on `id`, and m4code itself only when `includeApp` is explicitly set. On hosts
 * advertising `harness-updates-v1`, one `update.check` RPC with `target: "all"` or `"harnesses"` populates the
 * host's `UpdateState.harnesses`, which broadcasts live `{ type: "update" }` events and syncs to peers. Older
 * hosts fall back to per-harness `harness.checkUpdate` calls — they would ignore `target` and risk an app
 * download from a harnesses-only check.
 */
export async function checkUpdates(id: string, options?: { includeApp?: boolean }) {
  const env = useAppStore.getState().environments[id];
  const previous = useReports.getState()[id];
  if (!env || env.status !== "open" || previous?.checking) return;
  const includeApp = options?.includeApp === true;
  const harnessUpdates = supportsHarnessUpdates(env);
  const result: Report = includeApp
    ? { checking: true, agents: {} }
    : { checking: true, app: previous?.app, error: previous?.error, agents: {} };
  useReports.setState({ [id]: { ...result, agents: { ...result.agents } } });

  if (harnessUpdates) {
    // Capable host: one RPC populates UpdateState.harnesses and broadcasts live events to every surface.
    try {
      const state = await api.checkUpdate(id, { target: includeApp ? "all" : "harnesses" });
      if (includeApp) {
        result.app = state.availableVersion;
        result.error = state.error ?? undefined;
      }
      for (const h of state.harnesses ?? []) {
        result.agents[h.harness] =
          h.status === "error" && h.latest === null
            ? (h.error ?? "Update check failed")
            : { current: h.current, latest: h.latest, command: null, selfUpdates: h.selfUpdates };
      }
    } catch (error) {
      result.error = messageOf(error);
    }
  } else {
    // Older host: per-harness checks plus an app-only update.check when asked — never send `target`.
    const checks = env.harnesses.map(async ({ harness }) => {
      try {
        result.agents[harness] = await call<Versions | null>("harness.checkUpdate", { harness }, id);
      } catch (error) {
        result.agents[harness] = messageOf(error);
      }
    });
    if (includeApp) {
      try {
        const state = await api.checkUpdate(id);
        result.app = state.availableVersion;
        result.error = state.error ?? undefined;
      } catch (error) {
        result.error = messageOf(error);
      }
    }
    await Promise.all(checks);
  }

  result.checking = false;
  useReports.setState({ [id]: { ...result, agents: { ...result.agents } } });
  return result;
}

/**
 * What a harness row says about its version, and the update it offers when there is one. The live
 * `HarnessUpdateState` from `env.update.harnesses` (pushed by the host on every change) takes priority over the
 * local report, so `waitingForIdle`, `installing`, `ready` and `error` transitions from the TopBar, Devices or a
 * linked peer show here immediately. When `authoritative` is set (the host advertises `harness-updates-v1`),
 * a harness missing from the live data returns no status — stale report entries are never resurrected.
 * The returned `tone` drives the semantic status colour in `VersionLine`.
 */
export function agentUpdate(
  report: Report | undefined,
  harness: Harness,
  live?: HarnessUpdateState | null,
  authoritative = false,
) {
  if (live != null) {
    const summary = harnessStatusSummary(live, true);
    const status =
      live.status === "checking"
        ? "Checking for updates..."
        : live.status === "installing"
          ? "Updating..."
          : live.status === "waitingForIdle"
            ? `Waiting for ${Math.max(1, live.waitingSessions)} session${Math.max(1, live.waitingSessions) === 1 ? "" : "s"}...`
            : live.status === "ready" && live.latest
              ? `${live.current ? `${live.current} → ` : "v"}${live.latest}`
              : live.status === "error"
                ? (live.error ?? "Update failed")
                : live.selfUpdates
                  ? `${live.current ?? "Unknown version"} · updates automatically in the background`
                  : live.current !== null && live.latest !== null && live.current === live.latest
                    ? `${live.current} · up to date`
                    : live.current !== null || live.latest !== null
                      ? `${live.current ?? "Unknown version"} · latest ${live.latest ?? "unknown"}${live.selfUpdates ? " · updates automatically in the background" : ""}`
                      : null;
    return { status, update: null, checking: live.status === "checking", live, tone: summary.tone as UpdateTone | undefined };
  }
  if (authoritative) {
    // The host has authoritative harness data but this harness is not in it — do not fall back to stale reports.
    return { status: null, update: null, checking: false, live: null, tone: undefined };
  }
  const info = report?.agents[harness];
  const versions = info !== null && typeof info === "object" ? info : null;
  const status = typeof info === "string" ? info : info === null ? null
    : !info ? report?.checking ? "Checking for updates..." : null
    : !info.current || !info.latest ? `${info.current ?? "Unknown version"} · update check failed`
    // Neither is newer: the same, or a build ahead of the published one.
    : info.current === info.latest || newerStableVersion(info.latest, info.current) ? `${info.current} · up to date`
    : `${info.current} · latest ${info.latest}${info.selfUpdates ? " · updates automatically in the background" : ""}`;
  return { status, update: versions && upgradeAvailable(versions) ? versions : null, checking: report?.checking === true, live: null, tone: undefined };
}

/** The desktop app checks the primary host every six hours and opens Settings → Updates when anything is ready. */
export function useUpdateChecks(open: (page: "updates") => void) {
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
      // Any app update or coding-agent update ready — from the live host state or the check's own report.
      // Self-updating CLIs (Antigravity) and custom-path CLIs never trigger the toast: there is nothing to install.
      const live = useAppStore.getState().environments[id]?.update;
      const agentsReady =
        (live?.harnesses ?? []).some(isHarnessReadyToInstall) ||
        Object.values(result.agents).some(installableUpdate);
      if (result.app || agentsReady) {
        toast("Updates available", {
          id: "updates", duration: 15000,
          action: { label: "Review", onClick: () => open("updates") },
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
