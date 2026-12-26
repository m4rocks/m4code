import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import type { Harness } from "@/protocol/Harness";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { HarnessUpdateState, UpdateActionResult, UpdateCommand, UpdateState, UpdateTarget } from "@/protocol/UpdateState";
import { api } from "@/runtime/api";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

/**
 * The shared source of truth for app and coding-agent updates across the fleet: one selector merges every connected
 * environment and its linked peers into a flat list, and the status, guard and action helpers below are the only place
 * that formats an update state or dispatches an update command. Settings → Updates, the TopBar indicator and
 * Settings → Agents all read from here so they can never disagree.
 */

/** One host's app update situation, merged from a direct connection and peer reports. */
export interface FleetDeviceUpdate {
  hostId: string;
  hostName: string;
  isLocal: boolean;
  reachable: boolean;
  /** The connection commands route through: the host itself when directly open, else the open env linking it. */
  viaHostId: string | null;
  /** True when this client holds a direct open connection to the host. */
  direct: boolean;
  /** The host's `auto_resume_on_startup` setting, when known. */
  autoResumeOnStartup: boolean | null;
  update: UpdateState;
  /** Per-harness coding agent CLI update states on this host (empty when none installed/checked). */
  harnesses: HarnessUpdateState[];
  /** Whether the host advertises the `harness-updates-v1` capability (safe target/harness params on update RPCs). */
  supportsHarnessUpdates: boolean;
}

/** Whether a host advertises the `harness-updates-v1` capability — without it, `target`/`harness` params are ignored. */
export function supportsHarnessUpdates(env: EnvironmentState | undefined | null): boolean {
  return env?.welcome?.host.capabilities.includes("harness-updates-v1") === true;
}

/** What a host with no desktop shell attached reports: nothing to update, nothing known. */
export function fallbackUpdateState(version?: string | null): UpdateState {
  return {
    canUpdate: false,
    version: version ?? "",
    status: "idle",
    availableVersion: null,
    waitingSessions: 0,
    error: null,
    checkedAt: null,
  };
}

interface PeerReport {
  viaEnvId: string;
  viaEnvOpen: boolean;
  peer: PeerSummary;
}

/**
 * Every known host's update state, merged deterministically regardless of `environments` key order. Direct
 * environments and peer reports are collected into separate buckets first, then each host's best route and freshest
 * update state are selected by fixed rules: an open direct connection wins; then a reachable linked peer of an open
 * environment (primary first, then lexicographical); then an offline direct environment's last known state; then an
 * unreachable peer report.
 */
export function selectFleetUpdates(
  environments: Record<string, EnvironmentState>,
  primaryHostId: string | null,
): FleetDeviceUpdate[] {
  const directEnvs = new Map<string, EnvironmentState>();
  const peerReports = new Map<string, PeerReport[]>();

  for (const env of Object.values(environments)) {
    directEnvs.set(env.id, env);
    for (const peer of env.peers) {
      const reports = peerReports.get(peer.hostId) ?? [];
      reports.push({ viaEnvId: env.id, viaEnvOpen: env.status === "open", peer });
      peerReports.set(peer.hostId, reports);
    }
  }

  const allHostIds = new Set([...directEnvs.keys(), ...peerReports.keys()]);
  const devices: FleetDeviceUpdate[] = [];

  for (const hostId of allHostIds) {
    const directEnv = directEnvs.get(hostId);
    const reports = peerReports.get(hostId) ?? [];

    // Best route: open direct > reachable linked peer of an open env > offline direct > unreachable peer.
    let viaHostId: string | null = null;
    let direct = false;
    let reachable = false;

    if (directEnv !== undefined && directEnv.status === "open") {
      viaHostId = hostId;
      direct = true;
      reachable = true;
    } else {
      const candidates = reports
        .filter((r) => r.viaEnvOpen && r.peer.linked && r.peer.reachable)
        .sort((a, b) => {
          if (a.viaEnvId === primaryHostId) return -1;
          if (b.viaEnvId === primaryHostId) return 1;
          return a.viaEnvId.localeCompare(b.viaEnvId);
        });
      if (candidates.length > 0) {
        viaHostId = candidates[0]!.viaEnvId;
        reachable = true;
      }
      // Otherwise: offline direct env or unreachable peer — both stay unreachable with no route.
    }

    // Best update state: open direct env's own > freshest by checkedAt across all sources > fallback with version.
    let update: UpdateState;
    const directUpdate = directEnv?.update ?? null;
    if (directEnv !== undefined && directEnv.status === "open" && directUpdate !== null) {
      update = directUpdate;
    } else {
      const candidates: UpdateState[] = [];
      if (directUpdate !== null) candidates.push(directUpdate);
      for (const r of reports) {
        if (r.peer.update != null) candidates.push(r.peer.update);
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => (b.updatedAt ?? b.checkedAt ?? -1) - (a.updatedAt ?? a.checkedAt ?? -1));
        update = candidates[0]!;
      } else {
        const version =
          directEnv?.welcome?.host.version ??
          reports.find((r) => r.peer.update?.version)?.peer.update?.version ??
          "";
        update = fallbackUpdateState(version);
      }
    }

    const hostName =
      directEnv?.welcome?.host.hostName || directEnv?.name || reports[0]?.peer.hostName || hostId;
    devices.push({
      hostId,
      hostName,
      isLocal: directEnv?.isLocal ?? false,
      reachable,
      viaHostId,
      direct,
      autoResumeOnStartup: directEnv ? readAutoResume(directEnv) : null,
      update,
      harnesses: update.harnesses ?? [],
      // A direct env advertises the capability in its welcome; a peer-only device is inferred from its report
      // carrying harness states at all.
      supportsHarnessUpdates:
        supportsHarnessUpdates(directEnv) || (directEnv === undefined && update.harnesses !== undefined),
    });
  }

  devices.sort((a, b) => {
    if (a.hostId === primaryHostId) return -1;
    if (b.hostId === primaryHostId) return 1;
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });
  return devices;
}

function readAutoResume(env: EnvironmentState): boolean | null {
  const settings = env.settings;
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return null;
  const value = (settings as Record<string, unknown>)["auto_resume_on_startup"];
  return typeof value === "boolean" ? value : null;
}

/** The fleet's update states, recomputed only when the environments or their update states change. */
export function useFleetUpdates(): FleetDeviceUpdate[] {
  const environments = useAppStore((s) => s.environments);
  const primaryHostId = useAppStore((s) => s.primaryHostId);
  return useMemo(() => selectFleetUpdates(environments, primaryHostId), [environments, primaryHostId]);
}

export type UpdateTone = "busy" | "muted" | "waiting" | "ready" | "error" | "idle";

/** Whether `next` is a later stable release than `version`; a prerelease on either side is not compared. */
export function newerStableVersion(version: string, next: string): boolean {
  const stable = /^\d+\.\d+\.\d+$/;
  return stable.test(version) && stable.test(next) && next.localeCompare(version, "en", { numeric: true }) > 0;
}

/** The single tone-to-class mapping every update status label uses, shared by all consumers. */
export const UPDATE_TONE_CLASS: Record<UpdateTone, string> = {
  busy: "text-info",
  waiting: "text-warning",
  ready: "text-info",
  error: "text-destructive",
  idle: "text-muted-foreground",
  muted: "text-muted-foreground",
};

export interface UpdateStatusSummary {
  label: string;
  tone: UpdateTone;
}

/** One line saying what an update is doing, coloured by how much it needs attention. */
export function updateStatusSummary(update: UpdateState, reachable: boolean): UpdateStatusSummary {
  if (!reachable && update.status === "installing") return { label: "Restarting…", tone: "busy" };
  if (!reachable) return { label: "Offline", tone: "muted" };
  if (!update.canUpdate) return { label: "App updates unavailable", tone: "muted" };
  switch (update.status) {
    case "checking":
      return { label: "Checking…", tone: "busy" };
    case "installing":
      return { label: "Installing…", tone: "busy" };
    case "waitingForIdle": {
      const n = update.waitingSessions;
      if (n <= 0) return { label: "Waiting until idle…", tone: "waiting" };
      return { label: `Waiting for ${Math.max(1, n)} session${n === 1 ? "" : "s"}…`, tone: "waiting" };
    }
    case "ready":
      if (update.availableVersion) return { label: `v${update.availableVersion} ready`, tone: "ready" };
      return { label: "Update ready", tone: "ready" };
    case "error":
      return { label: update.error ?? "Update failed", tone: "error" };
    default:
      return update.checkedAt !== null
        ? { label: "Up to date", tone: "idle" }
        : { label: "Not checked yet", tone: "muted" };
  }
}

/** Whether an update state has a downloaded version ready to install (or a retryable error with one). */
export function isReadyToInstall(update: UpdateState): boolean {
  return (
    update.canUpdate &&
    update.availableVersion !== null &&
    (update.status === "ready" || update.status === "error")
  );
}

/** Whether a check can be sent to this device now. Excludes busy and deferred states — those have their own primary action. */
export function canCheckDevice(d: FleetDeviceUpdate): boolean {
  return (
    d.reachable &&
    d.viaHostId !== null &&
    d.update.canUpdate &&
    d.update.status !== "checking" &&
    d.update.status !== "installing" &&
    d.update.status !== "waitingForIdle"
  );
}

/** Whether a ready update can be installed on this device now. */
export function canInstallDevice(d: FleetDeviceUpdate): boolean {
  return d.reachable && d.viaHostId !== null && isReadyToInstall(d.update);
}

/** Whether a deferred install can be cancelled on this device now. */
export function canCancelDevice(d: FleetDeviceUpdate): boolean {
  return d.reachable && d.viaHostId !== null && d.update.canUpdate && d.update.status === "waitingForIdle";
}

/**
 * The ONE mutually-exclusive primary action for a device's current update state. Every surface (computer rows,
 * popover rows, About) renders at most this one action per device — never a check button beside an update button.
 */
export function primaryDeviceAction(d: FleetDeviceUpdate): "check" | "install" | "cancel" | "retry" | null {
  if (!d.reachable || d.viaHostId === null || !d.update.canUpdate) return null;
  switch (d.update.status) {
    case "waitingForIdle":
      return "cancel";
    case "ready":
      return d.update.availableVersion !== null ? "install" : null;
    case "error":
      return d.update.availableVersion !== null ? "retry" : "check";
    case "idle":
      return canCheckDevice(d) ? "check" : null;
    case "checking":
    case "installing":
      return null;
  }
}

// ---- harness (coding agent CLI) update helpers ---------------------------------------------------------------------

/** Whether a harness update state has a newer stable version ready to install (or a retryable error with one). */
export function isHarnessReadyToInstall(h: HarnessUpdateState): boolean {
  return (
    h.canUpdate &&
    h.current !== null &&
    h.latest !== null &&
    newerStableVersion(h.current, h.latest) &&
    (h.status === "ready" || h.status === "error")
  );
}

/** Whether a ready harness update can be installed on this device now. */
export function canInstallHarness(device: FleetDeviceUpdate, h: HarnessUpdateState): boolean {
  return device.reachable && device.viaHostId !== null && isHarnessReadyToInstall(h);
}

/** Whether a deferred harness install can be cancelled on this device now. */
export function canCancelHarness(device: FleetDeviceUpdate, h: HarnessUpdateState): boolean {
  return device.reachable && device.viaHostId !== null && h.status === "waitingForIdle";
}

/**
 * The ONE mutually-exclusive primary action for a harness's current update state, mirroring `primaryDeviceAction`.
 * Checking/installing show a subtle spinner; idle/self-updates show nothing in the popover and Devices.
 */
export function primaryHarnessAction(device: FleetDeviceUpdate, h: HarnessUpdateState): "install" | "cancel" | "retry" | null {
  if (!device.reachable || device.viaHostId === null) return null;
  if (h.status === "waitingForIdle") return "cancel";
  if (h.status === "ready" && isHarnessReadyToInstall(h)) return "install";
  if (h.status === "error" && isHarnessReadyToInstall(h)) return "retry";
  return null;
}

/**
 * Whether a device's m4code app itself has active update state worth surfacing in compact summaries (installing is
 * always active even while restarting offline; other states require the host to be reachable and capable of updating).
 */
export function isActiveAppUpdate(update: UpdateState, reachable: boolean): boolean {
  if (update.status === "installing") return true;
  if (!reachable || !update.canUpdate) return false;
  return (
    update.status === "checking" ||
    update.status === "ready" ||
    update.status === "waitingForIdle" ||
    update.status === "error"
  );
}

/**
 * Whether a harness sub-row has active update state — keeping "Up to date" and self-updating CLIs out of compact
 * summaries. Pass `reachable` to suppress stale offline ready/waiting/error entries while keeping in-flight installs.
 */
export function isActiveHarnessUpdate(h: HarnessUpdateState, reachable = true): boolean {
  if (h.status === "installing") return true;
  if (!reachable) return false;
  return (
    h.status === "checking" ||
    h.status === "ready" ||
    h.status === "waitingForIdle" ||
    h.status === "error"
  );
}

/** Whether a device has any active app or coding-agent update activity to display in the compact TopBar popover. */
export function isActiveDeviceUpdate(d: FleetDeviceUpdate): boolean {
  return isActiveAppUpdate(d.update, d.reachable) || d.harnesses.some((h) => isActiveHarnessUpdate(h, d.reachable));
}

/** Concise one-line summary of fleet update counts for both the compact TopBar header and Settings → Updates. */
export function fleetSummaryText(counts: FleetUpdateCounts, devices: readonly FleetDeviceUpdate[]): string {
  const parts: string[] = [];
  if (counts.readyCount > 0) parts.push(`${counts.readyCount} ready`);
  if (counts.installingCount > 0) parts.push(`${counts.installingCount} updating`);
  if (counts.waitingCount > 0) parts.push(`${counts.waitingCount} waiting`);
  if (counts.errorCount > 0) parts.push(`${counts.errorCount} failed`);
  if (parts.length > 0) return parts.join(" · ");
  if (devices.length === 0) return "No devices connected";
  const anyChecking = devices.some(
    (d) =>
      d.reachable &&
      (d.update.status === "checking" || d.harnesses.some((h) => h.status === "checking")),
  );
  if (anyChecking) return "Checking for updates…";
  const isDeviceChecked = (d: FleetDeviceUpdate) =>
    d.update.checkedAt !== null || d.harnesses.some((h) => h.checkedAt !== null);
  const reachable = devices.filter((d) => d.reachable);
  const offlineCount = devices.length - reachable.length;
  if (reachable.length === 0) return offlineCount === 1 ? "Offline" : `${offlineCount} offline`;
  const uncheckedReachable = reachable.filter((d) => !isDeviceChecked(d)).length;
  if (uncheckedReachable === reachable.length) return "Not checked yet";
  if (uncheckedReachable > 0) {
    return `${uncheckedReachable} not checked${offlineCount > 0 ? ` · ${offlineCount} offline` : ""}`;
  }
  return offlineCount > 0 ? `Up to date · ${offlineCount} offline` : "All up to date";
}

/** One line saying what a harness update is doing, coloured by how much it needs attention. */
export function harnessStatusSummary(h: HarnessUpdateState, reachable: boolean): UpdateStatusSummary {
  if (!reachable && h.status === "installing") return { label: "Updating…", tone: "busy" };
  if (!reachable) return { label: "Offline", tone: "muted" };
  switch (h.status) {
    case "checking":
      return { label: "Checking…", tone: "busy" };
    case "installing":
      return { label: "Updating…", tone: "busy" };
    case "waitingForIdle": {
      const n = Math.max(1, h.waitingSessions);
      return { label: `Waiting for ${n} session${n === 1 ? "" : "s"}…`, tone: "waiting" };
    }
    case "ready":
      if (h.latest) return { label: `${h.current ? `${h.current} → ` : "v"}${h.latest}`, tone: "ready" };
      return { label: "Update ready", tone: "ready" };
    case "error":
      return { label: h.error ?? "Update failed", tone: "error" };
    default:
      if (h.selfUpdates) return { label: "Updates in background", tone: "muted" };
      if (!h.canUpdate && h.current !== null && h.latest !== null && newerStableVersion(h.current, h.latest)) {
        return { label: `${h.latest} available · update manually`, tone: "muted" };
      }
      return h.checkedAt !== null
        ? { label: "Up to date", tone: "idle" }
        : { label: "Not checked yet", tone: "muted" };
  }
}

/**
 * Whether a fleet-wide check (app + coding agents) can be sent to this device now: reachable, routed, and nothing
 * already checking, installing or waiting. Headless hosts (no desktop shell) qualify through their coding agents.
 */
export function canCheckDeviceAll(d: FleetDeviceUpdate): boolean {
  if (!d.reachable || d.viaHostId === null) return false;
  if (d.update.status === "checking" || d.update.status === "installing" || d.update.status === "waitingForIdle") return false;
  return !d.harnesses.some((h) => h.status === "checking" || h.status === "installing" || h.status === "waitingForIdle");
}

export interface FleetUpdateCounts {
  readyCount: number;
  waitingCount: number;
  installingCount: number;
  errorCount: number;
  checkableCount: number;
  hasActivity: boolean;
}

/** How many devices sit in each update state, for badges and fleet-level buttons. Apps and coding agents count together. */
export function fleetUpdateCounts(devices: FleetDeviceUpdate[]): FleetUpdateCounts {
  let readyCount = 0;
  let waitingCount = 0;
  let installingCount = 0;
  let errorCount = 0;
  let checkableCount = 0;
  for (const d of devices) {
    if (canInstallDevice(d)) readyCount++;
    if (d.update.status === "waitingForIdle" && d.reachable) waitingCount++;
    if (d.update.status === "installing") installingCount++;
    if (d.update.status === "error" && d.reachable) errorCount++;
    for (const h of d.harnesses) {
      if (canInstallHarness(d, h)) readyCount++;
      if (h.status === "waitingForIdle" && d.reachable) waitingCount++;
      if (h.status === "installing") installingCount++;
      if (h.status === "error" && d.reachable) errorCount++;
    }
    // "Check all" uses the exact same predicate as the dispatch plan, so the button never shows when the
    // resulting plan would be empty.
    if (canCheckDeviceAll(d)) checkableCount++;
  }
  return {
    readyCount,
    waitingCount,
    installingCount,
    errorCount,
    checkableCount,
    hasActivity: readyCount > 0 || waitingCount > 0 || installingCount > 0 || errorCount > 0,
  };
}

const ACTION_MESSAGES: Record<UpdateCommand, { noRoute: string; failure: string }> = {
  check: { noRoute: "Cannot check", failure: "Could not check" },
  install: { noRoute: "Cannot update", failure: "Could not update" },
  cancel: { noRoute: "Cannot cancel the update on", failure: "Could not cancel the update on" },
};

/**
 * The shared route resolution, dispatch and error-toast logic behind every single-device update command. `opts`
 * carries the optional `hostId` (peer routing), `harness` and `target` params; the caller builds them from the
 * device's route and capability.
 */
async function dispatchUpdateAction(
  device: FleetDeviceUpdate,
  action: UpdateCommand,
  opts: { hostId?: string; harness?: Harness; target?: UpdateTarget },
): Promise<UpdateState | null> {
  const messages = ACTION_MESSAGES[action];
  if (device.viaHostId === null) {
    toast.error(`${messages.noRoute} ${device.hostName}: no connection to it.`);
    return null;
  }
  try {
    switch (action) {
      case "check":
        return await api.checkUpdate(device.viaHostId, opts);
      case "install":
        return await api.installUpdate(device.viaHostId, opts);
      case "cancel":
        return await api.cancelUpdate(device.viaHostId, opts);
    }
  } catch (error) {
    toast.error(`${messages.failure} ${device.hostName}`, { description: messageOf(error) });
    return null;
  }
}

/**
 * Dispatches one update command to one device through its route, surfacing errors as toasts. The single
 * implementation behind `checkDeviceUpdate`, `installDeviceUpdate` and `cancelDeviceUpdate`.
 */
export function runDeviceUpdateAction(
  device: FleetDeviceUpdate,
  action: UpdateCommand,
): Promise<UpdateState | null> {
  return dispatchUpdateAction(device, action, device.direct ? {} : { hostId: device.hostId });
}

/** Asks one device to check for an update; surfaces the error as a toast and returns null. */
export function checkDeviceUpdate(device: FleetDeviceUpdate): Promise<UpdateState | null> {
  return runDeviceUpdateAction(device, "check");
}

/** Asks one device to install its ready update; surfaces the error as a toast and returns null. */
export function installDeviceUpdate(device: FleetDeviceUpdate): Promise<UpdateState | null> {
  return runDeviceUpdateAction(device, "install");
}

/** Cancels one device's deferred install; surfaces the error as a toast and returns null. */
export function cancelDeviceUpdate(device: FleetDeviceUpdate): Promise<UpdateState | null> {
  return runDeviceUpdateAction(device, "cancel");
}

/**
 * Dispatches one update command to one coding agent CLI on a device through its route, surfacing errors as toasts.
 * The harness-scoped sibling of `runDeviceUpdateAction`, sharing the same route resolution and error handling.
 */
export function runHarnessUpdateAction(
  device: FleetDeviceUpdate,
  harness: Harness,
  action: UpdateCommand,
): Promise<UpdateState | null> {
  return dispatchUpdateAction(device, action, {
    ...(device.direct ? {} : { hostId: device.hostId }),
    harness,
  });
}

/**
 * Asks one device to check for updates to BOTH m4code (when updatable) AND all its coding agents — one RPC with
 * `target: "all"`, so headless Linux hosts without a desktop shell can still check their CLIs. Hosts without the
 * `harness-updates-v1` capability get an app-only check (the `target` param would be ignored).
 */
export function checkDeviceAllUpdates(device: FleetDeviceUpdate): Promise<UpdateState | null> {
  return dispatchUpdateAction(device, "check", {
    ...(device.direct ? {} : { hostId: device.hostId }),
    ...(device.supportsHarnessUpdates ? { target: "all" as UpdateTarget } : {}),
  });
}

/**
 * A keyed pending-action registry so concurrent fleet actions never overwrite or prematurely clear each other.
 * `run` adds the key before starting and removes it in `finally`, using functional updates throughout.
 */
export function usePendingActions(): {
  isBusy: (key: string) => boolean;
  run: (key: string, fn: () => Promise<unknown>) => Promise<unknown>;
} {
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const isBusy = useCallback((key: string) => pending.has(key), [pending]);
  const run = useCallback((key: string, fn: () => Promise<unknown>) => {
    setPending((prev) => new Set(prev).add(key));
    return fn().finally(() => {
      setPending((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    });
  }, []);
  return { isBusy, run };
}

/** One dispatch step in a fleet action plan. */
export interface FleetActionStep {
  /** `single` dispatches one host; `all` is the batch call on the primary covering it and its linked peers. */
  kind: "single" | "all";
  /** The connection to route through. */
  hostId: string;
  /** Set when routing through a forwarder to reach an indirect peer. */
  targetHostId?: string;
  /** The `target` param for the RPC — only set when the target host advertises `harness-updates-v1`. */
  target?: UpdateTarget;
}

export interface FleetActionPlan {
  /** Waves run in order; steps within a wave run in parallel. */
  waves: FleetActionStep[][];
}

/**
 * Plans fleet-wide update actions so every eligible host is dispatched exactly once, indirect peers reachable
 * through any open connection are included, and installs run in topological waves (forwarders dispatch to their
 * dependents before restarting themselves):
 *
 * 1. Indirect peers via non-primary forwarders — `api.*Update(viaHostId, targetHostId)`.
 * 2. Directly-connected non-primary hosts not linked to the primary — `api.*Update(hostId)`.
 * 3. The primary and its linked peers — one batch `api.*AllUpdates(primaryHostId)` call, which the host
 *    executes linked-peers-first and itself last.
 *
 * When the primary is not open there is no wave 3; waves 1 and 2 cover everything reachable.
 *
 * `target` is attached to each step only when that step's host advertises `harness-updates-v1`; older hosts
 * receive an app-only call since they would ignore the param.
 */
export function planFleetActions(
  devices: FleetDeviceUpdate[],
  environments: Record<string, EnvironmentState>,
  primaryHostId: string | null,
  predicate: (d: FleetDeviceUpdate) => boolean,
  target?: UpdateTarget,
): FleetActionPlan {
  const primaryEnv = primaryHostId !== null ? environments[primaryHostId] : undefined;
  const primaryOpen = primaryEnv?.status === "open";
  const primaryLinkedIds =
    primaryOpen && primaryEnv !== undefined
      ? new Set(primaryEnv.peers.filter((p) => p.linked && p.reachable).map((p) => p.hostId))
      : new Set<string>();

  const wave1: FleetActionStep[] = [];
  const wave2: FleetActionStep[] = [];
  let needsWave3 = false;
  // Wave 3 always dispatches to `primaryHostId`, so its wire target depends on whether the primary supports
  // `harness-updates-v1` — even when only a linked peer (and not the primary itself) matched `predicate`.
  const wave3Target: UpdateTarget | undefined = supportsHarnessUpdates(primaryEnv) ? target : undefined;

  for (const device of devices) {
    if (!predicate(device)) continue;
    const stepTarget = device.supportsHarnessUpdates ? target : undefined;
    if (primaryOpen && primaryHostId !== null && (device.hostId === primaryHostId || primaryLinkedIds.has(device.hostId))) {
      // Covered by the batch call on the primary — never dispatch these individually.
      needsWave3 = true;
    } else if (device.direct && device.viaHostId !== null) {
      wave2.push({ kind: "single", hostId: device.viaHostId, target: stepTarget });
    } else if (!device.direct && device.viaHostId !== null) {
      wave1.push({ kind: "single", hostId: device.viaHostId, targetHostId: device.hostId, target: stepTarget });
    }
    // Devices with no route are skipped.
  }

  const waves: FleetActionStep[][] = [];
  if (wave1.length > 0) waves.push(wave1);
  if (wave2.length > 0) waves.push(wave2);
  if (needsWave3 && primaryHostId !== null) waves.push([{ kind: "all", hostId: primaryHostId, target: wave3Target }]);
  return { waves };
}

/** Runs a planned fleet action, collecting per-host results from single dispatches and batch calls. */
async function executeFleetPlan(
  plan: FleetActionPlan,
  command: "check" | "install",
): Promise<Record<string, UpdateActionResult>> {
  const results = new Map<string, UpdateActionResult>();

  for (const wave of plan.waves) {
    await Promise.all(
      wave.map(async (step) => {
        if (step.kind === "all") {
          try {
            const batch =
              command === "check"
                ? await api.checkAllUpdates(step.hostId, step.target)
                : await api.installAllUpdates(step.hostId, step.target);
            for (const [hostId, result] of Object.entries(batch)) {
              results.set(hostId, result);
            }
          } catch (error) {
            results.set(step.hostId, { ok: false, error: messageOf(error) });
          }
          return;
        }
        const targetId = step.targetHostId ?? step.hostId;
        const opts = {
          ...(step.targetHostId ? { hostId: step.targetHostId } : {}),
          ...(step.target ? { target: step.target } : {}),
        };
        try {
          const state =
            command === "check"
              ? await api.checkUpdate(step.hostId, opts)
              : await api.installUpdate(step.hostId, opts);
          results.set(targetId, { ok: true, state });
        } catch (error) {
          results.set(targetId, { ok: false, error: messageOf(error) });
        }
      }),
    );
  }

  return Object.fromEntries(results);
}

/** Checks every checkable device exactly once, indirect peers included, via the topology-aware planner. */
export async function checkAllFleetUpdates(
  devices: FleetDeviceUpdate[],
  environments: Record<string, EnvironmentState>,
  primaryHostId: string | null,
): Promise<Record<string, UpdateActionResult>> {
  const plan = planFleetActions(devices, environments, primaryHostId, canCheckDeviceAll, "all");
  const results = await executeFleetPlan(plan, "check");
  const failed = Object.values(results).filter((r) => !r.ok).length;
  if (failed > 0) {
    toast.error(`Update check failed on ${failed} device${failed === 1 ? "" : "s"}`);
  }
  return results;
}

/**
 * Installs every ready update exactly once, in topological waves: indirect peers first (so no forwarder restarts
 * before dispatching to its dependents), then direct non-primary hosts, then the primary and its linked peers last.
 * A device qualifies when its app OR any coding agent has a ready update; one `target: "all"` RPC covers both.
 */
export async function installAllFleetUpdates(
  devices: FleetDeviceUpdate[],
  environments: Record<string, EnvironmentState>,
  primaryHostId: string | null,
): Promise<Record<string, UpdateActionResult>> {
  const plan = planFleetActions(
    devices,
    environments,
    primaryHostId,
    (d) => canInstallDevice(d) || d.harnesses.some((h) => canInstallHarness(d, h)),
    "all",
  );
  const results = await executeFleetPlan(plan, "install");

  // Count apps and coding agents separately: one device can be updating its app and two CLIs at once.
  let installing = 0;
  let deferred = 0;
  let failed = 0;
  for (const result of Object.values(results)) {
    if (!result.ok) {
      failed++;
      continue;
    }
    const state = result.state;
    if (state.status === "error") failed++;
    else if (state.status === "waitingForIdle") deferred++;
    else if (state.status === "installing") installing++;
    for (const h of state.harnesses ?? []) {
      if (h.status === "error") failed++;
      else if (h.status === "waitingForIdle") deferred++;
      else if (h.status === "installing") installing++;
    }
  }

  if (failed > 0) {
    toast.error(`Update failed for ${failed} ${failed === 1 ? "item" : "items"}`);
  }
  if (installing > 0 && deferred > 0) {
    toast.success(`Updating ${installing}… (${deferred} deferred until idle)`);
  } else if (installing > 0) {
    toast.success(installing === 1 ? "Update started" : `Updating ${installing}…`);
  } else if (deferred > 0) {
    toast.warning(`${deferred} ${deferred === 1 ? "update" : "updates"} deferred until idle`);
  }
  return results;
}
