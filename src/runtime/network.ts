import { useSyncExternalStore } from "react";

import { runCommand } from "@/shell/commands/registry";
import type { NetworkAccess, NetworkMember } from "@/protocol/NetworkMember";

import { api } from "./api";
import { clientId, useHosts, type PendingJoin } from "./hosts";
import { lazyToast } from "./lazyToast";
import {
  accessConflictsIn,
  accessIn,
  fullHostIn,
  nextConflictDelayIn,
  peerListIgnoredIn,
  sameNetwork,
  unjoinedHostsIn,
  type AccessConflict,
  type NetworkEnvironments,
} from "./networkState";
import { refreshVisiblePeers, useAppStore, type EnvironmentState } from "./store";
import { httpBase } from "./upload";

export type { PendingJoin } from "./hosts";
export type { AccessConflict, NetworkEnvironment, NetworkEnvironments } from "./networkState";

/**
 * The device network as this client sees it: which connected computer is full, which is controlled, which ones are
 * not yet in the same network, and the one-at-a-time work of introducing them.
 */

/** What a connected computer may do: controlled by belief, or the accused of a live dispute. */
export function accessOf(hostId: string): NetworkAccess {
  return accessIn(useAppStore.getState().environments, hostId);
}

export function useAccessOf(hostId: string): NetworkAccess {
  const environments = useAppStore((state) => state.environments);
  return useHosts(() => accessIn(environments, hostId));
}

/** A connected host with full access that can add, remove or change a member; the local one, then the primary. */
export function fullHost(exceptId?: string): string | null {
  const state = useAppStore.getState();
  return fullHostIn(state.environments, state.primaryHostId, exceptId);
}

/** Open conflicts that need the user: mutual accusations now, or a lone accuser that persisted for 45 seconds. */
export function accessConflicts(environments: NetworkEnvironments): AccessConflict[] {
  return accessConflictsIn(environments, Date.now());
}

interface ConflictSnapshot {
  environments: NetworkEnvironments;
  conflicts: AccessConflict[];
}

const conflictListeners = new Set<() => void>();
let conflictSnapshot: ConflictSnapshot = { environments: {}, conflicts: [] };
let conflictSnapshotKey = "";
let conflictTimer: ReturnType<typeof setTimeout> | null = null;
let conflictTimerDue = 0;

function keyOf(conflicts: readonly AccessConflict[]): string {
  return conflicts.map((pair) => `${pair.firstId}\u0000${pair.secondId}`).join("\u0001");
}

function clearConflictTimer(): void {
  if (conflictTimer !== null) clearTimeout(conflictTimer);
  conflictTimer = null;
  conflictTimerDue = 0;
}

let lastCheckedEnvironments: NetworkEnvironments | null = null;
let lastCheckedControlled: readonly string[] | null = null;
/** When the next waiting standoff becomes a question, as of the last full check; null when none is waiting. */
let nextConflictAt: number | null = null;

function armConflictTimer(due: number, now: number): void {
  if (conflictTimer !== null && due >= conflictTimerDue) return;
  clearConflictTimer();
  conflictTimerDue = due;
  conflictTimer = setTimeout(() => {
    conflictTimer = null;
    conflictTimerDue = 0;
    const beforeKey = conflictSnapshotKey;
    refreshConflictSnapshot(true);
    if (conflictSnapshotKey !== beforeKey) {
      for (const listener of conflictListeners) listener();
    }
  }, Math.max(1, due - now));
}

/**
 * Recomputes the snapshot, schedules only the next standoff deadline, and never polls without one. A check whose
 * inputs are the very references the last full check saw — and whose deadline has not come due — answers from the
 * snapshot as it stands: store churn that leaves `environments` (and the controlled list) untouched costs nothing.
 */
function refreshConflictSnapshot(force = false): ConflictSnapshot {
  const environments = useAppStore.getState().environments;
  const controlled = useHosts.getState().controlled;
  const now = Date.now();
  if (!force && lastCheckedEnvironments === environments && lastCheckedControlled === controlled) {
    if (nextConflictAt === null) return conflictSnapshot;
    if (now < nextConflictAt) {
      // A listener that arrived after the timer was let go still gets its deadline.
      if (conflictTimer === null) armConflictTimer(nextConflictAt, now);
      return conflictSnapshot;
    }
    // Due: fall through and recompute even though nothing referenced changed.
  }
  lastCheckedEnvironments = environments;
  lastCheckedControlled = controlled;
  const conflicts = accessConflictsIn(environments, now);
  const key = keyOf(conflicts);
  if (conflictSnapshotKey !== key) {
    conflictSnapshot = { environments, conflicts };
    conflictSnapshotKey = key;
  }
  const delay = nextConflictDelayIn(environments, now);
  nextConflictAt = delay === null ? null : now + delay;
  if (delay === null) {
    clearConflictTimer();
  } else {
    armConflictTimer(now + delay, now);
  }
  return conflictSnapshot;
}

function subscribeConflicts(listener: () => void): () => void {
  conflictListeners.add(listener);
  const check = () => {
    const previousKey = conflictSnapshotKey;
    refreshConflictSnapshot();
    if (conflictSnapshotKey !== previousKey) listener();
  };
  const detachApp = useAppStore.subscribe(check);
  const detachHosts = useHosts.subscribe(check);
  check();
  return () => {
    conflictListeners.delete(listener);
    detachApp();
    detachHosts();
    if (conflictListeners.size === 0) clearConflictTimer();
  };
}

/** Live conflict list; schedules the one timer a lone standoff needs, and no polling when there is none. */
export function useAccessConflicts(): AccessConflict[] {
  return useSyncExternalStore(subscribeConflicts, () => refreshConflictSnapshot().conflicts);
}

/** The user answered a conflict: `trustedId` stays full and `otherId` becomes controlled. */
export function settleAccess(trustedId: string, otherId: string): void {
  useHosts.getState().settleAccess(trustedId, otherId);
}

/** Pending introductions, persisted with the saved hosts. */
export function pendingJoins(): readonly PendingJoin[] {
  return useHosts.getState().pendingJoins;
}

/**
 * Connected hosts not in one network with the anchor, and not already waiting to join. A headless lone host with no
 * peers yields the anchor to the one visible computer beside it so the action is taken from the computer at hand.
 */
export function unjoinedHosts(
  environments: NetworkEnvironments,
  primaryHostId: string | null = useAppStore.getState().primaryHostId,
  pending: readonly PendingJoin[] = useHosts.getState().pendingJoins,
): { anchorId: string; hostId: string }[] {
  return unjoinedHostsIn(environments, primaryHostId, new Set(pending.map((entry) => entry.hostId)));
}

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

const attempts = new Map<string, { attempts: number; nextAt: number }>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimerAt = 0;
let retrying = false;
let rerun = false;
let stopScheduler: (() => void) | null = null;

const memberJoinedSeen = new Set<string>();
/** Hosts this client introduces to each other itself, and until when: whoever did it needs no notice of it. */
const introducing = new Map<string, number>();
/** How long the news of a join may take to come around through the other computers. */
const NEWS_MS = 60_000;

function savePending(hostId: string, access: NetworkAccess, anchorId: string | null | undefined): void {
  useHosts.getState().addPendingJoin({ hostId, access, ...(anchorId == null ? {} : { anchorId }) });
}

/** The computer to introduce a waiting one through: the chosen one, else another full member of that same network. */
function anchorFor(environments: Record<string, EnvironmentState>, pending: PendingJoin): string | null {
  const { hostId, anchorId } = pending;
  if (anchorId === undefined) return fullHostIn(environments, useAppStore.getState().primaryHostId, hostId);
  const usable = (env: EnvironmentState | undefined) =>
    env !== undefined && env.id !== hostId && env.status === "open" && !peerListIgnoredIn(environments, env.id);
  if (usable(environments[anchorId])) return anchorId;
  return (
    Object.values(environments).find(
      (env) => usable(env) && env.peers.some((peer) => peer.hostId === anchorId && peer.linked),
    )?.id ?? null
  );
}

/** What about a host's peers can make a waiting introduction work; not its sessions or when somebody was last seen. */
const reachOf = (env: EnvironmentState): string =>
  env.peers.map((peer) => `${peer.hostId} ${peer.address} ${peer.linked} ${peer.reachable} ${peer.access ?? ""}`).join("\n");

function clearPending(hostId: string): void {
  useHosts.getState().removePendingJoin(hostId);
  attempts.delete(hostId);
}

function recordFailure(hostId: string): void {
  const count = (attempts.get(hostId)?.attempts ?? 0) + 1;
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (count - 1));
  attempts.set(hostId, { attempts: count, nextAt: Date.now() + delay });
}

function clearRetryTimer(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  retryTimerAt = 0;
}

function scheduleKick(delayMs: number): void {
  if (stopScheduler === null) return;
  const at = Date.now() + Math.max(0, delayMs);
  if (retryTimer !== null) {
    if (retryTimerAt <= at) return;
    clearTimeout(retryTimer);
  }
  retryTimerAt = at;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    retryTimerAt = 0;
    void runPending();
  }, Math.max(0, delayMs));
}

function isConnectionFailure(error: unknown): boolean {
  // The host wraps every transport error in "Could not reach …"; a refusal it carried back is a real answer.
  const message = error instanceof Error ? error.message : String(error);
  return /could not reach|timed out|fetch failed|disconnected|offline/i.test(
    message,
  );
}

function addressOf(hostId: string, target: EnvironmentState): string | null {
  const advertised = target.welcome?.host.address?.trim();
  if (advertised) return advertised;
  const saved =
    useHosts.getState().hosts.find((host) => host.id === hostId) ??
    useHosts.getState().hosts.find((host) => host.url === target.url);
  if (saved !== undefined) {
    try {
      return httpBase(saved.url);
    } catch {
      return null;
    }
  }
  if (target.url) {
    try {
      return httpBase(target.url);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Introduces `hostId` to the anchor's network with a manual code opened on `hostId` itself. When either end is away,
 * or the anchor cannot reach `hostId`, the introduction waits in the saved hosts and returns "waiting"; refusals
 * throw with the host's own words.
 */
export async function joinNetwork(
  hostId: string,
  access: NetworkAccess,
  anchorId?: string,
): Promise<"joined" | "waiting"> {
  const state = useAppStore.getState();
  const environments = state.environments;
  const target = environments[hostId];
  const anchor = anchorId ?? fullHost(hostId);
  const anchorEnv = anchor === null || anchor === undefined ? undefined : environments[anchor];
  if (
    target === undefined ||
    target.status !== "open" ||
    anchor === null ||
    anchor === undefined ||
    anchor === hostId ||
    anchorEnv === undefined ||
    anchorEnv.status !== "open"
  ) {
    savePending(hostId, access, anchor);
    if (access === "controlled") useHosts.getState().settleControlled(hostId);
    return "waiting";
  }
  if (peerListIgnoredIn(environments, anchor)) {
    throw new Error("Connect to a computer with Full access first.");
  }
  if (sameNetwork(anchorEnv, target)) {
    clearPending(hostId);
    if (access === "controlled") useHosts.getState().settleControlled(hostId);
    else useHosts.getState().settleFull(hostId);
    return "joined";
  }
  if (access === "controlled" && target.peers.some((peer) => peer.linked)) {
    const name = target.name || hostId;
    throw new Error(
      `${name} already belongs to a network with other computers. Remove it there first, or give it Full access.`,
    );
  }
  const address = addressOf(hostId, target);
  if (address === null) {
    throw new Error(`Cannot find the address of ${target.name || hostId}.`);
  }
  for (const id of [hostId, anchor]) introducing.set(id, Infinity);
  try {
    const { code } = await api.pairDevice(hostId, "full");
    await api.linkPeer(address, code, access, anchor);
    for (const id of [hostId, anchor]) introducing.set(id, Date.now() + NEWS_MS);
  } catch (error) {
    introducing.delete(hostId);
    introducing.delete(anchor);
    if (isConnectionFailure(error)) {
      savePending(hostId, access, anchor);
      if (access === "controlled") useHosts.getState().settleControlled(hostId);
      recordFailure(hostId);
      scheduleKick(RETRY_BASE_MS);
      return "waiting";
    }
    throw error;
  }
  clearPending(hostId);
  if (access === "controlled") useHosts.getState().settleControlled(hostId);
  else useHosts.getState().settleFull(hostId);
  return "joined";
}

export async function setAccess(hostId: string, access: NetworkAccess): Promise<void> {
  const anchor = fullHost(hostId);
  if (anchor === null) throw new Error("Connect to a computer with Full access first.");
  await api.setPeerAccess(hostId, access, anchor);
  if (access === "controlled") useHosts.getState().settleControlled(hostId);
  else useHosts.getState().settleFull(hostId);
}

export async function removeFromNetwork(hostId: string): Promise<void> {
  const anchor = fullHost(hostId);
  if (anchor === null) throw new Error("Connect to a computer with Full access first.");
  await api.unlinkPeer(hostId, anchor);
  clearPending(hostId);
  try {
    const { disconnectHost } = await import("./boot");
    await disconnectHost(hostId);
  } catch {
    // The host may already be gone from this device; the removal on the network still stands.
  }
}

function shouldDropPending(
  hostId: string,
  environments: Record<string, EnvironmentState>,
  hosts: ReturnType<typeof useHosts.getState>,
): boolean {
  if (hosts.dismissedPeerIds.includes(hostId)) return true;
  const env = environments[hostId];
  const saved = hosts.hosts.some((host) => host.id === hostId || (env !== undefined && host.url === env.url));
  return !saved && env?.isLocal !== true;
}

async function runPending(): Promise<void> {
  if (retrying) {
    rerun = true;
    return;
  }
  if (stopScheduler === null) return;
  retrying = true;
  try {
    for (;;) {
      if (stopScheduler === null) return;
      const environments = useAppStore.getState().environments;
      const hosts = useHosts.getState();
      const list = hosts.pendingJoins;
      if (list.length === 0) return;
      const now = Date.now();
      let nextWake: number | null = null;
      let attempted = false;
      for (const pending of list) {
        if (shouldDropPending(pending.hostId, environments, hosts)) {
          hosts.removePendingJoin(pending.hostId);
          attempts.delete(pending.hostId);
          continue;
        }
        const anchorId = anchorFor(environments, pending);
        const env = environments[pending.hostId];
        const anchor = anchorId === null ? undefined : environments[anchorId];
        if (anchor !== undefined && env !== undefined && sameNetwork(anchor, env)) {
          hosts.removePendingJoin(pending.hostId);
          attempts.delete(pending.hostId);
          continue;
        }
        if (env?.status !== "open" || anchor?.status !== "open") continue;
        const retry = attempts.get(pending.hostId);
        if (retry !== undefined && retry.nextAt > now) {
          nextWake = nextWake === null ? retry.nextAt : Math.min(nextWake, retry.nextAt);
          continue;
        }
        attempted = true;
        try {
          const outcome = await joinNetwork(pending.hostId, pending.access, anchorId ?? undefined);
          if (outcome === "joined") {
            attempts.delete(pending.hostId);
          } else {
            const retry = attempts.get(pending.hostId);
            if (retry === undefined || retry.nextAt <= now) recordFailure(pending.hostId);
          }
        } catch (error) {
          // A refusal will not change by itself: the computer is offered as not in the network again, and says why there.
          console.warn("A waiting computer could not join the network", error);
          clearPending(pending.hostId);
        }
        break;
      }
      if (attempted) continue;
      if (nextWake !== null) scheduleKick(Math.max(0, nextWake - Date.now()));
      return;
    }
  } finally {
    retrying = false;
    if (rerun) {
      rerun = false;
      scheduleKick(0);
    }
  }
}

/**
 * Watches host status and peer changes and retries waiting introductions, one at a time with backoff. Returns the
 * stop function. Starting again begins with fresh retry state.
 */
export function startNetwork(): () => void {
  stopScheduler?.();
  clearRetryTimer();
  attempts.clear();
  memberJoinedSeen.clear();
  const detachStore = useAppStore.subscribe((state, previous) => {
    let wake = false;
    for (const [id, env] of Object.entries(state.environments)) {
      const before = previous.environments[id];
      if (env.status === "open" && before?.status !== "open") wake = true;
      if (
        before !== undefined &&
        ((env.peers !== before.peers && reachOf(env) !== reachOf(before)) ||
          env.claims !== before.claims ||
          env.access !== before.access ||
          env.openSince !== before.openSince)
      ) {
        wake = true;
      }
    }
    if (!wake) return;
    for (const [hostId, retry] of attempts) attempts.set(hostId, { ...retry, nextAt: 0 });
    scheduleKick(0);
  });
  const detachHosts = useHosts.subscribe((state, previous) => {
    // Later, since the store itself makes some of these changes while it takes in a peer list.
    if (state.controlled !== previous.controlled) queueMicrotask(refreshVisiblePeers);
    if (state.pendingJoins === previous.pendingJoins) return;
    for (const entry of state.pendingJoins) {
      const retry = attempts.get(entry.hostId);
      if (retry !== undefined) attempts.set(entry.hostId, { ...retry, nextAt: 0 });
    }
    scheduleKick(0);
  });
  const stop = () => {
    if (stopScheduler !== stop) return;
    detachStore();
    detachHosts();
    clearRetryTimer();
    attempts.clear();
    stopScheduler = null;
  };
  stopScheduler = stop;
  scheduleKick(0);
  return stop;
}

/** Drops introductions the news window has closed on, so the map holds only what is still suppressing a notice. */
function pruneIntroducing(now: number): void {
  for (const [id, until] of introducing) if (until <= now) introducing.delete(id);
}

/** Shows one member-joined notice per member and join time, never for this client, the local host, or its reporter. */
export function handleMemberJoined(member: NetworkMember, fromHostId: string): boolean {
  if (member.removed) return false;
  pruneIntroducing(Date.now());
  const environments = useAppStore.getState().environments;
  if (accessIn(environments, fromHostId) === "controlled") return false;
  if (member.id === fromHostId || (introducing.get(member.id) ?? 0) > Date.now()) return false;
  if (member.kind === "client" && member.id === clientId()) return false;
  const local = Object.values(environments).find((env) => env.isLocal);
  if (member.kind === "host" && local !== undefined && member.id === local.id) return false;
  const key = `${member.id}\u0000${member.joinedAt}`;
  if (memberJoinedSeen.has(key)) return false;
  memberJoinedSeen.add(key);
  const parts: string[] = [];
  const by = member.addedBy?.trim();
  if (by) parts.push(`Added from ${by}.`);
  if (member.kind === "host" && member.access === "controlled") parts.push("Controlled only.");
  const description = parts.length > 0 ? parts.join(" ") : undefined;
  lazyToast.info(`${member.name.trim() || member.id} joined your network`, {
    ...(description === undefined ? {} : { description }),
    action: { label: "Review", onClick: () => runCommand("settings.devices") },
  });
  return true;
}
