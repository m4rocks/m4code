import { create } from "zustand";

import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { Event } from "@/protocol/Event";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { MachineKind } from "@/protocol/MachineKind";
import type { NetworkAccess } from "@/protocol/NetworkMember";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { Project } from "@/protocol/Project";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { UpdateState } from "@/protocol/UpdateState";
import type { UsageWindow } from "@/protocol/UsageWindow";
import type { Welcome } from "@/protocol/Welcome";
import { without } from "@/lib/utils";

import { appendTo } from "./eventBatch";
import type { ConnectionStatus } from "./rpc";
import { reachableSocketUrl, displayHostName, useHosts } from "./hosts";
import { inDisputeIn, isHeadless, peerListIgnoredIn, type PeerClaim } from "./networkState";
import { pendingCloseApplies, pendingCloses, rememberedHosts, replicas, replicaFor, type RememberedHost } from "./sessionCache";

/**
 * The workspace across every connected host. Each host fills its own `EnvironmentState` via `host.hello` and live
 * `Event` notifications; top-level `threads` and `projects` are merged across all connected hosts so the sidebar
 * shows one unified session list while `threadHosts` / `projectHosts` track ownership for session-level routing.
 */

export interface ThreadDetails {
  entries: Entry[];
  entryTimestamps?: Array<number | null>;
  /** Per entry, how a user message arrived when not straight from the composer. */
  entryOrigins?: Array<EntryOrigin | null>;
  state: ThreadState | null;
  /** Kept from before, and on screen only until the host answers with the conversation as it is now. */
  seeded?: true;
  /** Monotonic content revision from the host while idle, sent back as `ifContent` to skip unchanged history. */
  contentVersion?: number | null;
}

export interface EnvironmentState {
  id: string;
  name: string;
  url: string;
  address: string | null;
  isLocal: boolean;
  status: ConnectionStatus;
  welcome: Welcome | null;
  projects: Project[];
  threads: Record<string, ThreadSummary>;
  harnesses: HarnessInfo[];
  usage: UsageWindow[];
  settings: JsonValue | null;
  /** The peers this client goes by: `reported`, or none while this host is controlled or in a dispute. */
  peers: PeerSummary[];
  /** This host's own last peer list, as it came. */
  reported?: PeerSummary[];
  /** What this host itself may do in the network, as Welcome and `peers` events report it. */
  access?: NetworkAccess;
  /** Raw claims from this host's own peer list, with the time each access level was first seen. */
  claims?: Record<string, PeerClaim>;
  /** When this host's socket became open, or null while it is not open. */
  openSince?: number | null;
  /** Why this host is unreachable or failing, when one is known; cleared once it connects and welcomes us. */
  lastError?: string | null;
  /** App update state reported by this host's desktop shell (or null when unknown). */
  update?: UpdateState | null;
  /** Per-process host boot token and latest workspace sequence number for conditional `host.hello`. */
  bootId?: string | null;
  lastSeq?: number | null;
}

/**
 * Why a session's desktop cannot be reached from here: its socket was just lost and may be back in a moment; it is
 * down; it is up but this page cannot open its address (an HTTPS page and a desktop without Tailscale HTTPS); or it is
 * up and reachable, but this client is not connected to it.
 */
export type HostAway = "reconnecting" | "offline" | "needsHttps" | "notConnected";

/** A desktop that owns listed sessions but that this client is not connected to. */
export interface RemoteHost {
  name: string;
  /** Why it cannot be reached directly; null when a live relay reaches it, named in `liveVia`. */
  away: HostAway | null;
  /** The connected host proxying live calls and events to this one, when one does. */
  liveVia?: string;
}

/** What a turn in flight looks like when its desktop cannot say otherwise: no agent running, for all this client knows. */
export const STALE_BUSY = new Set<ThreadSummary["status"]>(["starting", "working", "needsYou"]);

export interface AppState {
  status: ConnectionStatus;
  welcome: Welcome | null;
  projects: Project[];
  threads: Record<string, ThreadSummary>;
  harnesses: HarnessInfo[];
  usage: UsageWindow[];
  settings: JsonValue | null;
  /** Details for the threads whose conversation is open, kept in step with `entry`, `truncate` and `state`. */
  details: Record<string, ThreadDetails>;
  /**
   * Thread ids whose conversation this client holds: the one on screen plus the parked warm ones behind it, all
   * re-fetched after a reconnect.
   */
  openThreads: string[];

  /** All simultaneously connected (or reconnecting) host environments keyed by host id. */
  environments: Record<string, EnvironmentState>;
  /** Local host on desktop, or the first connected remote host on web. */
  primaryHostId: string | null;
  /** Preferred usage source across sidebar remounts, independent of the selected session. */
  usageHostId: string | null;
  /** Host currently targeted by the active session or new-session composer. */
  activeSessionHostId: string | null;
  /** Owning host id for every thread in `threads`. */
  threadHosts: Record<string, string>;
  /**
   * Names of the hosts that own listed sessions but are not in `environments`: desktops this client is not connected
   * to, whose sessions a linked desktop passed on or this client remembers.
   */
  remoteHosts: Record<string, RemoteHost>;
  /** Owning host id for every project in `projects`. */
  projectHosts: Record<string, string>;

  setDetails: (id: string, detail: ThreadDetail) => void;
  dropDetails: (id: string) => void;
  openThread: (id: string) => void;
  closeThread: (id: string) => void;

  upsertEnvironment: (env: Partial<EnvironmentState> & { id: string }) => void;
  removeEnvironment: (id: string) => void;
  setEnvironmentStatus: (hostId: string, status: ConnectionStatus) => void;
  setEnvironmentError: (id: string, error: string | null) => void;
  applyEnvironmentWelcome: (
    hostId: string,
    welcome: Welcome,
    meta?: { url?: string; isLocal?: boolean; address?: string | null },
  ) => void;
  applyEnvironmentEvent: (hostId: string, event: Event) => void;
  /** Applies a full animation frame's coalesced events in one store commit instead of N separate writes. */
  applyEnvironmentEvents: (batch: ReadonlyArray<{ hostId: string; event: Event }>) => void;
  setActiveSessionHost: (hostId: string | null) => void;
}

/** Whether a host's sessions cannot be reached from here: its socket dropped, or never opened after the first try. */
export function hostOffline(status: ConnectionStatus): boolean {
  return status === "reconnecting" || status === "offline";
}

/**
 * The connected host that proxies live calls and events to `targetHostId`, when one can. A direct open
 * connection always wins and returns null here. The relay must itself be open, advertise `peer-proxy-v1` and
 * `peer-live-v1`, and list the target as a linked, live peer of its own — a single hop, never a peer reached
 * through another peer. The window's own host is preferred for the lowest latency, then host id order.
 */
export function findLiveRelay(
  targetHostId: string,
  environments: Record<string, EnvironmentState> = useAppStore.getState().environments,
): { viaHostId: string; peer: PeerSummary } | null {
  if (environments[targetHostId]?.status === "open") return null;
  let best: { viaHostId: string; peer: PeerSummary; isLocal: boolean } | null = null;
  for (const env of Object.values(environments)) {
    if (env.status !== "open") continue;
    const capabilities = env.welcome?.host.capabilities ?? [];
    if (!capabilities.includes("peer-proxy-v1") || !capabilities.includes("peer-live-v1")) continue;
    const peer = trustedPeers(environments, env).find((candidate) => candidate.hostId === targetHostId);
    if (peer === undefined || peer.live !== true || !peer.linked || typeof peer.viaHostId === "string") continue;
    if (
      best === null ||
      Number(env.isLocal) > Number(best.isLocal) ||
      (env.isLocal === best.isLocal && env.id < best.viaHostId)
    ) {
      best = { viaHostId: env.id, peer, isLocal: env.isLocal };
    }
  }
  return best === null ? null : { viaHostId: best.viaHostId, peer: best.peer };
}

/** What a desktop runs on: as it says itself, else as a linked one passed on, else as last known. */
export function machineOf(state: Pick<AppState, "environments">, hostId: string): MachineKind | null {
  const own = state.environments[hostId]?.welcome?.host;
  if (isHeadless(own)) return "server";
  if (own?.machine) return own.machine;
  for (const env of Object.values(state.environments)) {
    if (peerListIgnoredIn(state.environments, env.id)) continue;
    const passed = env.peers.find((peer) => peer.hostId === hostId)?.machine;
    if (passed) return passed;
  }
  return rememberedHosts()[hostId]?.machine ?? null;
}

/** The connected hosts as every list draws them: this computer first, then by name. */
export function orderEnvironments(environments: Record<string, EnvironmentState>): EnvironmentState[] {
  return Object.values(environments).sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name));
}

const DEFAULT_ENV_ID = "local";

function indexThreads(threads: ThreadSummary[]): Record<string, ThreadSummary> {
  const out: Record<string, ThreadSummary> = {};
  for (const thread of threads) out[thread.id] = thread;
  return out;
}

/** `list` with `value` at `index`, which may be one past its end. */
function put<T>(list: readonly T[], index: number, value: T): T[] {
  const next = list.slice();
  next[index] = value;
  return next;
}

/** One fact per entry, brought to `length` with the entries nothing is known of as null. */
function padded<T>(list: Array<T | null> = [], length: number): Array<T | null> {
  if (list.length === length) return list;
  return Array.from({ length }, (_, index) => list[index] ?? null);
}

function detailsOf(details: Record<string, ThreadDetails>, id: string): ThreadDetails {
  return details[id] ?? { entries: [], state: null };
}

function emptyEnvironment(id: string): EnvironmentState {
  return {
    id,
    name: id === DEFAULT_ENV_ID ? "This computer" : id,
    url: "",
    address: null,
    isLocal: id === DEFAULT_ENV_ID,
    status: "connecting",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    access: "full",
    claims: {},
    openSince: null,
    lastError: null,
    update: null,
  };
}

/** Only peers that carried an access level become claims; `since` stays while that access is unchanged. */
function claimsFromPeers(
  peers: readonly PeerSummary[],
  previous: Record<string, PeerClaim> | undefined,
  now: number,
): Record<string, PeerClaim> {
  const claims: Record<string, PeerClaim> = {};
  for (const peer of peers) {
    if (peer.access !== "full" && peer.access !== "controlled") continue;
    const old = previous?.[peer.hostId];
    claims[peer.hostId] = { access: peer.access, since: old?.access === peer.access ? old.since : now };
  }
  if (previous !== undefined) {
    const before = Object.entries(previous);
    if (
      before.length === Object.keys(claims).length &&
      before.every(([id, claim]) => claims[id]?.access === claim.access && claims[id]?.since === claim.since)
    ) {
      return previous;
    }
  }
  return claims;
}

/** Derives every host's `peers` from what it reported and whom this client believes now. */
function visiblePeers(environments: Record<string, EnvironmentState>): {
  environments: Record<string, EnvironmentState>;
  changed: boolean;
} {
  let next = environments;
  let changed = false;
  for (const env of Object.values(environments)) {
    const reported = env.reported ?? env.peers;
    const peers = peerListIgnoredIn(environments, env.id) ? [] : reported;
    if (env.peers === peers || (env.peers.length === 0 && peers.length === 0)) continue;
    if (!changed) {
      next = { ...environments };
      changed = true;
    }
    next[env.id] = { ...env, reported, peers };
  }
  return { environments: next, changed };
}

/** Applies one host's own peer list: claims, belief, vouched links and the peer list consumers may merge. */
function applyPeerList(
  environments: Record<string, EnvironmentState>,
  hostId: string,
  access: NetworkAccess,
  rawPeers: readonly PeerSummary[],
  isLocal: boolean,
  previousClaims?: Record<string, PeerClaim>,
): { environments: Record<string, EnvironmentState>; updated: EnvironmentState; clearedOther: boolean } {
  const existing = environments[hostId] ?? emptyEnvironment(hostId);
  const claims = claimsFromPeers(rawPeers, previousClaims ?? existing.claims, Date.now());
  const candidate: EnvironmentState = { ...existing, id: hostId, access, claims, peers: [] };
  let next = { ...environments, [hostId]: candidate };
  const hosts = useHosts.getState();
  if (access === "controlled") hosts.markControlled(hostId);
  // This window's own computer is believed about itself, so one that was raised again is not kept as controlled.
  else if (isLocal) hosts.uncontrol(hostId);
  if (isLocal) {
    for (const peer of rawPeers) {
      if (peer.hostId === hostId) continue;
      if (peer.access === "controlled") hosts.markControlled(peer.hostId);
      else if (peer.access === "full") hosts.uncontrol(peer.hostId);
    }
  }
  const current = useHosts.getState();
  if (current.controlled.includes(hostId) || access === "controlled") {
    hosts.clearVouched(hostId);
  } else {
    const linked = rawPeers
      .filter((peer) => peer.hostId !== hostId && peer.linked && peer.access !== "controlled")
      .map((peer) => peer.hostId);
    hosts.setVouched(hostId, linked);
    if (!isLocal && !inDisputeIn(next, hostId)) {
      for (const peer of rawPeers) {
        if (peer.access === "full" && peer.hostId !== hostId) hosts.uncontrol(peer.hostId);
      }
    }
  }
  const reported = [...rawPeers];
  next = { ...environments, [hostId]: { ...candidate, reported, peers: peerListIgnoredIn(next, hostId) ? [] : reported } };
  const cleared = visiblePeers(next);
  return { environments: cleared.environments, updated: cleared.environments[hostId]!, clearedOther: cleared.changed };
}

/** The peers a host may sway us with: a controlled host or dispute side holds no usable list. */
function trustedPeers(environments: Record<string, EnvironmentState>, env: EnvironmentState): readonly PeerSummary[] {
  return peerListIgnoredIn(environments, env.id) ? [] : env.peers;
}

/**
 * Merges thread summaries into `threads` / `threadHosts`: live environments in display order (later wins), then
 * replicas, offline environments, peers and remembered hosts as fills. A host with no live list of its own keeps its
 * sessions listed: as a linked desktop last heard them, else as this client last saw them. A desktop this client
 * disconnected from stays out. Pending closes and stale busy status are applied here for both the full rebuild and
 * `mergeOneThread`. `only` restricts the merge to one thread; `remoteHosts`, when given, records unconnected sources.
 */
function mergeThreads(
  environments: Record<string, EnvironmentState>,
  target: { threads: Record<string, ThreadSummary>; threadHosts: Record<string, string> },
  options: { only?: string; remoteHosts?: Record<string, RemoteHost> } = {},
): void {
  const { only, remoteHosts } = options;
  const { threads, threadHosts } = target;
  // Local environment first so ordering stays predictable across updates.
  const ordered = orderEnvironments(environments);
  for (const env of ordered) {
    if (hostOffline(env.status)) continue;
    if (only !== undefined) {
      const thread = env.threads[only];
      if (thread !== undefined) {
        threads[thread.id] = thread;
        threadHosts[thread.id] = env.id;
      }
      continue;
    }
    for (const thread of Object.values(env.threads)) {
      threads[thread.id] = thread;
      threadHosts[thread.id] = env.id;
    }
  }
  // A desktop this client disconnected from stays out, as it does from auto-connect.
  const dismissed = new Set<string>(useHosts.getState().dismissedPeerIds);
  const fill = (hostId: string, name: string, list: readonly ThreadSummary[]) => {
    const env = environments[hostId];
    if ((env?.welcome && !hostOffline(env.status)) || dismissed.has(hostId) || list.length === 0) return;
    if (remoteHosts !== undefined && environments[hostId] === undefined) remoteHosts[hostId] = { name, away: "offline" };
    const pending = pendingCloses(hostId);
    for (const summary of list) {
      if (only !== undefined && summary.id !== only) continue;
      const replica = replicaFor(hostId, summary.id);
      if (replica?.summary === null) continue;
      const choice = pending.find((row) => pendingCloseApplies(row, hostId, summary));
      const thread = choice
        ? { ...summary, closedAt: choice.closedAt, snoozedUntil: choice.snoozedUntil || null }
        : summary;
      const current = threads[thread.id];
      if (current && (threadHosts[thread.id] !== hostId || current.lastActivity >= thread.lastActivity)) continue;
      threads[thread.id] = STALE_BUSY.has(thread.status) ? { ...thread, status: "stopped" } : thread;
      threadHosts[thread.id] = hostId;
    }
  };
  const cached = new Map<string, RememberedHost>();
  for (const row of replicas.values()) {
    if (!row.summary || (only !== undefined && row.summary.id !== only)) continue;
    const host = cached.get(row.hostId) ?? { name: row.hostName, threads: [] };
    host.threads.push(row.summary);
    cached.set(row.hostId, host);
  }
  for (const [id, host] of cached) fill(id, host.name, host.threads);
  for (const env of ordered) {
    if (hostOffline(env.status)) fill(env.id, env.name, Object.values(env.threads));
    for (const peer of trustedPeers(environments, env)) fill(peer.hostId, peer.hostName, peer.threads ?? []);
  }
  for (const [id, host] of Object.entries(rememberedHosts())) fill(id, host.name, host.threads);
}

/**
 * The merged workspace views used throughout the UI, over `environments`. `state` holds the views as they were, which
 * stay for the lists that `rebuild` says did not change.
 */
function projectEnvironments(
  state: AppState,
  environments: Record<string, EnvironmentState>,
  rebuild: { threads?: boolean; projects?: boolean } = {},
  primaryHostId = state.primaryHostId,
): Partial<AppState> {
  const list = Object.values(environments);
  const kept = primaryHostId !== null ? environments[primaryHostId] : undefined;
  // The desktop's own host always leads. Without one (a phone, a browser), the host chosen stays while it has ever
  // connected and is not offline, so a reconnect does not move new sessions elsewhere; but settling on the first one
  // listed while it was still connecting kept a desktop that never came up as the source of the usage limits, the
  // harnesses and the settings, and every one of them stayed empty, so a connected host takes over from that one.
  const resolvedPrimaryId =
    list.find((env) => env.isLocal)?.id ??
    (kept !== undefined && kept.welcome !== null && kept.status !== "offline" ? kept.id : undefined) ??
    list.find((env) => env.status === "open")?.id ??
    kept?.id ??
    list[0]?.id ??
    null;
  const primary = resolvedPrimaryId === null ? null : (environments[resolvedPrimaryId] ?? null);

  let status: ConnectionStatus = "offline";
  if (list.some((env) => env.status === "open")) status = "open";
  else if (list.some((env) => env.status === "reconnecting")) status = "reconnecting";
  else if (list.some((env) => env.status === "connecting")) status = "connecting";
  else if (list.length === 0 && state.status === "connecting" && useHosts.getState().hosts.length > 0) status = "connecting";

  const { threads: rebuildThreads = true, projects: rebuildProjects = true } = rebuild;
  let { threads, threadHosts, remoteHosts, projects, projectHosts } = state;

  if (rebuildThreads || rebuildProjects) {
    // Local environment first so ordering stays predictable across updates.
    const ordered = orderEnvironments(environments);
    if (rebuildThreads) {
      threads = {};
      threadHosts = {};
      remoteHosts = {};
      mergeThreads(environments, { threads, threadHosts }, { remoteHosts });
      for (const env of ordered) {
        for (const peer of trustedPeers(environments, env)) {
          const remote = remoteHosts[peer.hostId];
          if (remote === undefined || !peer.reachable) continue;
          if (reachableSocketUrl(peer.address) !== null) remote.away = "notConnected";
          else if (remote.away === "offline") remote.away = "needsHttps";
        }
      }
      // An indirect desktop a live relay reaches is not away at all: its sessions answer through the relay.
      for (const [hostId, remote] of Object.entries(remoteHosts)) {
        const relay = findLiveRelay(hostId, environments);
        if (relay === null) continue;
        remote.away = null;
        remote.liveVia = relay.viaHostId;
      }
    }
    if (rebuildProjects) {
      projects = [];
      projectHosts = {};
      const seenProjects = new Set<string>();
      for (const env of ordered) {
        for (const project of env.projects) {
          if (seenProjects.has(project.id)) continue;
          seenProjects.add(project.id);
          projects.push(project);
          projectHosts[project.id] = env.id;
        }
      }
    }
  }

  return {
    environments,
    status,
    welcome: primary?.welcome ?? null,
    projects,
    threads,
    harnesses: primary?.harnesses ?? [],
    usage: primary?.usage ?? [],
    settings: primary?.settings ?? null,
    threadHosts,
    projectHosts,
    remoteHosts,
    primaryHostId: resolvedPrimaryId,
  };
}

/**
 * Where one `entry` event lands. An index past the end means events were lost between the host and here, and
 * pushing would file the entry under the wrong number: report it so the caller re-fetches instead.
 */
export function placeEntry(
  entries: Entry[],
  index: number,
  entry: Entry,
): { entries: Entry[]; missed: boolean } {
  if (index > entries.length) return { entries, missed: true };
  return { entries: put(entries, index, entry), missed: false };
}

export function createAppStore() {
  return create<AppState>()((set) => ({
    status: "connecting",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    details: {},
    openThreads: [],
    environments: {},
    primaryHostId: null,
    usageHostId: null,
    activeSessionHostId: null,
    threadHosts: {},
    projectHosts: {},
    remoteHosts: {},

    upsertEnvironment: (env) =>
      set((state) => {
        const existing = state.environments[env.id] ?? emptyEnvironment(env.id);
        const status = env.status ?? existing.status;
        const openSince =
          env.openSince !== undefined
            ? env.openSince
            : status === "open"
              ? existing.status === "open"
                ? (existing.openSince ?? Date.now())
                : Date.now()
              : null;
        const next: EnvironmentState = { ...existing, ...env, openSince };
        return projectEnvironments(
          state,
          { ...state.environments, [env.id]: next },
          {},
          next.isLocal ? next.id : state.primaryHostId,
        );
      }),

    removeEnvironment: (id) =>
      set((state) => {
        if (!(id in state.environments)) return {};
        const removedThreads = new Set(Object.keys(state.environments[id]?.threads ?? {}));
        const details = { ...state.details };
        for (const tid of removedThreads) delete details[tid];
        return {
          details,
          openThreads: state.openThreads.filter((tid) => !removedThreads.has(tid)),
          activeSessionHostId: state.activeSessionHostId === id ? null : state.activeSessionHostId,
          ...projectEnvironments(
            state,
            visiblePeers(without(state.environments, id)).environments,
            {},
            state.primaryHostId === id ? null : state.primaryHostId,
          ),
        };
      }),

    setEnvironmentStatus: (hostId, status) =>
      set((state) => {
        const added = state.environments[hostId] === undefined;
        const current = state.environments[hostId] ?? emptyEnvironment(hostId);
        if (current.status === status && !added && (status !== "open" || current.openSince != null)) return {};
        const openSince =
          status === "open" ? (current.status === "open" ? (current.openSince ?? Date.now()) : Date.now()) : null;
        // A host that is open again has no failure left to explain.
        const lastError = status === "open" ? null : current.lastError;
        // A dispute lasts only while both of its hosts are connected.
        const seen = visiblePeers({ ...state.environments, [hostId]: { ...current, status, openSince, lastError } });
        return projectEnvironments(
          state,
          seen.environments,
          // A host now among the environments is no longer a remote one.
          { threads: added || seen.changed || hostOffline(current.status) !== hostOffline(status), projects: false },
        );
      }),

    setEnvironmentError: (id, error) =>
      set((state) => {
        const env = state.environments[id];
        if (env === undefined || env.lastError === error) return {};
        return { environments: { ...state.environments, [id]: { ...env, lastError: error } } };
      }),

    applyEnvironmentWelcome: (hostId, welcome, meta) =>
      set((state) => {
        const realId = welcome.host.environmentId || hostId;
        const existing = state.environments[realId] ?? state.environments[hostId] ?? emptyEnvironment(realId);
        const isLocal = meta?.isLocal ?? existing.isLocal;
        const keepWorkspace = welcome.threadsUnchanged === true && existing.welcome !== null;
        const access = welcome.access ?? "full";
        const openSince = existing.status === "open" ? (existing.openSince ?? Date.now()) : null;
        // A user-chosen alias on the saved host overrides the name the host reports for itself.
        const saved = useHosts.getState().hosts.find((host) => host.id === realId || host.id === hostId);
        const updatedBase: EnvironmentState = {
          ...existing,
          id: realId,
          name: displayHostName({ name: welcome.host.hostName || existing.name, alias: saved?.alias }),
          url: meta?.url ?? existing.url,
          address: welcome.host.address ?? meta?.address ?? existing.address,
          isLocal,
          welcome,
          projects: keepWorkspace ? existing.projects : welcome.projects,
          threads: keepWorkspace ? existing.threads : indexThreads(welcome.threads),
          harnesses: welcome.harnesses,
          usage: welcome.usage,
          settings: welcome.settings,
          access,
          openSince,
          lastError: null,
          update: welcome.update ?? null,
          bootId: welcome.bootId ?? null,
          lastSeq: welcome.seq,
        };
        const baseEnvironments = {
          ...(hostId === realId ? state.environments : without(state.environments, hostId)),
          [realId]: updatedBase,
        };
        const applied = applyPeerList(baseEnvironments, realId, access, welcome.peers ?? [], isLocal, existing.claims);
        const updated = applied.updated;
        const nextPrimary = isLocal
          ? realId
          : state.primaryHostId === hostId
            ? realId
            : state.primaryHostId;
        const nextActive = state.activeSessionHostId === hostId ? realId : state.activeSessionHostId;
        const rebuild =
          keepWorkspace && hostId === realId
            ? { threads: applied.clearedOther || peersAffectThreads(existing.peers, updated.peers), projects: false }
            : {};
        return {
          activeSessionHostId: nextActive,
          ...projectEnvironments(state, applied.environments, rebuild, nextPrimary),
        };
      }),

    applyEnvironmentEvent: (hostId, event) => set((state) => reduceEvent(state, hostId, event)),

    applyEnvironmentEvents: (batch) =>
      set((state) => {
        if (batch.length === 0) return {};
        if (batch.length === 1) return reduceEvent(state, batch[0]!.hostId, batch[0]!.event);
        let current = state;
        let changed = false;
        for (const item of batch) {
          const patch = reduceEvent(current, item.hostId, item.event);
          if (Object.keys(patch).length > 0) {
            current = { ...current, ...patch };
            changed = true;
          }
        }
        return changed ? current : {};
      }),

    setActiveSessionHost: (hostId) => set({ activeSessionHostId: hostId }),

    setDetails: (id, detail) =>
      set((state) => {
        const { entries, entryTimestamps, entryOrigins, summary, contentVersion, unchanged } = detail;
        const existing = state.details[id];
        const nextDetail: ThreadDetails =
          unchanged === true && existing !== undefined
            ? {
                entries: existing.entries,
                ...(existing.entryTimestamps ? { entryTimestamps: existing.entryTimestamps } : {}),
                ...(existing.entryOrigins ? { entryOrigins: existing.entryOrigins } : {}),
                state: detail.state,
                contentVersion: contentVersion ?? existing.contentVersion ?? null,
              }
            : {
                entries,
                ...(entryTimestamps ? { entryTimestamps } : {}),
                ...(entryOrigins ? { entryOrigins } : {}),
                state: detail.state,
                ...(contentVersion !== undefined ? { contentVersion } : {}),
              };
        const details = { ...state.details, [id]: nextDetail };
        const hostId = state.threadHosts[id] ?? state.primaryHostId;
        if (hostId !== null && state.environments[hostId] !== undefined) {
          return { details, ...withThread(state, hostId, summary) };
        }
        return { details, threads: { ...state.threads, [summary.id]: summary } };
      }),

    dropDetails: (id) => set((state) => ({ details: without(state.details, id) })),

    openThread: (id) =>
      set((state) => ({
        openThreads: state.openThreads.includes(id) ? state.openThreads : [...state.openThreads, id],
      })),

    closeThread: (id) =>
      set((state) => ({ openThreads: state.openThreads.filter((open) => open !== id) })),
  }));
}

/**
 * Merges one thread into the merged views by running the same source scan `projectEnvironments` runs in a full
 * rebuild, restricted to this thread. It still scans the remote sources' thread lists (replicas, offline environments,
 * peers, remembered hosts), so it saves rebuilding the other threads rather than each list scan. Returns the winning
 * host id and thread, or null when no source has the thread.
 */
function mergeOneThread(
  environments: Record<string, EnvironmentState>,
  threadId: string,
): { hostId: string; thread: ThreadSummary } | null {
  const threads: Record<string, ThreadSummary> = {};
  const threadHosts: Record<string, string> = {};
  mergeThreads(environments, { threads, threadHosts }, { only: threadId });
  const thread = threads[threadId];
  const hostId = threadHosts[threadId];
  return thread !== undefined && hostId !== undefined ? { hostId, thread } : null;
}

/** Whether two summaries say the same, field by field (`context` by the numbers it holds). */
function sameThreadSummary(a: ThreadSummary, b: ThreadSummary): boolean {
  if (a === b) return true;
  const sameContext =
    a.context === b.context ||
    (a.context != null && b.context != null && a.context.used === b.context.used && a.context.size === b.context.size);
  return (
    sameContext &&
    a.id === b.id &&
    a.projectId === b.projectId &&
    a.cwd === b.cwd &&
    a.title === b.title &&
    a.harness === b.harness &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.permission === b.permission &&
    a.status === b.status &&
    a.statusReason === b.statusReason &&
    a.createdAt === b.createdAt &&
    a.lastActivity === b.lastActivity &&
    a.lastVisitedAt === b.lastVisitedAt &&
    a.snoozedUntil === b.snoozedUntil &&
    a.pinnedAt === b.pinnedAt &&
    a.closedAt === b.closedAt &&
    a.parentId === b.parentId &&
    a.side === b.side &&
    a.worktree === b.worktree &&
    a.tokens === b.tokens &&
    a.costUsd === b.costUsd &&
    a.position === b.position &&
    a.currentStep === b.currentStep &&
    a.titlePending === b.titlePending &&
    a.limitResetsAt === b.limitResetsAt &&
    a.resumes === b.resumes &&
    a.projectOnly === b.projectOnly &&
    a.native === b.native
  );
}

/**
 * Summaries an optimistic patch put in place and has not yet rolled back. A host event confirming those same
 * values must still replace the object: the rollback compares identity, so leaving the optimistic object in
 * place would let a late rejection undo a change the host already accepted.
 */
const optimisticSummaries = new WeakSet<ThreadSummary>();

/** One session's summary put into its host's list and the merged one. */
function withThread(state: AppState, hostId: string, thread: ThreadSummary, seq?: number): Partial<AppState> {
  const env = state.environments[hostId] ?? emptyEnvironment(hostId);
  const lastSeq = seq !== undefined && seq > 0 ? Math.max(env.lastSeq ?? 0, seq) : env.lastSeq;
  // Unchanged everywhere it is listed: no clone of the environment, its threads, or the merged list — the
  // references downstream selectors key on stay put. Only a sequence the host has moved past still lands.
  const listed = env.threads[thread.id];
  const mergedSummary = state.threads[thread.id];
  if (
    listed !== undefined &&
    mergedSummary !== undefined &&
    state.threadHosts[thread.id] === hostId &&
    sameThreadSummary(listed, thread) &&
    sameThreadSummary(mergedSummary, thread) &&
    !optimisticSummaries.has(mergedSummary)
  ) {
    return lastSeq === env.lastSeq
      ? {}
      : { environments: { ...state.environments, [hostId]: { ...env, lastSeq } } };
  }
  const environments = { ...state.environments, [hostId]: { ...env, lastSeq, threads: { ...env.threads, [thread.id]: thread } } };
  const sameOwner = state.threadHosts[thread.id] === hostId;
  if (sameOwner || Object.keys(environments).length <= 1) {
    return {
      environments,
      threads: { ...state.threads, [thread.id]: thread },
      ...(sameOwner ? {} : { threadHosts: { ...state.threadHosts, [thread.id]: hostId } }),
    };
  }
  // Owner changed across multiple environments: merge just this thread instead of rebuilding every list.
  const merged = mergeOneThread(environments, thread.id);
  if (merged === null) {
    // No source holds the thread any more: drop it from the merged views.
    return {
      environments,
      threads: without(state.threads, thread.id),
      threadHosts: without(state.threadHosts, thread.id),
    };
  }
  const ownerChanged = merged.hostId !== state.threadHosts[thread.id];
  return {
    environments,
    threads: { ...state.threads, [thread.id]: merged.thread },
    ...(ownerChanged ? { threadHosts: { ...state.threadHosts, [thread.id]: merged.hostId } } : {}),
  };
}

/** Whether two string lists hold the same strings in the same order. */
function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/** Whether a peer list update changed anything `projectEnvironments` reads when merging remote threads. */
function peersAffectThreads(prev: readonly PeerSummary[], next: readonly PeerSummary[]): boolean {
  if (prev === next) return false;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.hostId !== b.hostId ||
      a.hostName !== b.hostName ||
      a.reachable !== b.reachable ||
      a.address !== b.address ||
      a.access !== b.access ||
      a.linked !== b.linked ||
      a.live !== b.live ||
      a.viaHostId !== b.viaHostId ||
      !sameStrings(a.liveCapabilities, b.liveCapabilities)
    ) {
      return true;
    }
    const at = a.threads ?? [];
    const bt = b.threads ?? [];
    if (at.length !== bt.length) return true;
    for (let j = 0; j < at.length; j++) {
      const ta = at[j]!;
      const tb = bt[j]!;
      if (
        ta.id !== tb.id ||
        ta.status !== tb.status ||
        ta.lastActivity !== tb.lastActivity ||
        ta.closedAt !== tb.closedAt ||
        ta.title !== tb.title ||
        ta.snoozedUntil !== tb.snoozedUntil ||
        ta.pinnedAt !== tb.pinnedAt
      ) {
        return true;
      }
    }
  }
  return false;
}

function reduceEvent(state: AppState, hostId: string, event: Event): Partial<AppState> {
  if (event.type === "append") {
    const entry = appendTo(state.details[event.threadId]?.entries[event.index], event);
    return entry === null ? {} : reduceEvent(state, hostId, { type: "entry", threadId: event.threadId, index: event.index, entry });
  }
  // Detail events update the thread details map directly regardless of which environment sent them.
  if (event.type === "entry") {
    const current = detailsOf(state.details, event.threadId);
    const placed = placeEntry(current.entries, event.index, event.entry);
    if (placed.missed) return {};
    let entryTimestamps = padded(current.entryTimestamps, placed.entries.length);
    if (entryTimestamps[event.index] === null) entryTimestamps = put(entryTimestamps, event.index, Date.now());
    let entryOrigins = padded(current.entryOrigins, placed.entries.length);
    // An update of an entry that names no origin keeps the one it had: only a new message says how it came.
    if (event.origin !== undefined && entryOrigins[event.index] !== event.origin) {
      entryOrigins = put(entryOrigins, event.index, event.origin);
    }
    return {
      details: {
        ...state.details,
        [event.threadId]: { ...current, entries: placed.entries, entryTimestamps, entryOrigins, contentVersion: null },
      },
    };
  }
  if (event.type === "truncate") {
    const current = detailsOf(state.details, event.threadId);
    return {
      details: {
        ...state.details,
        [event.threadId]: {
          ...current,
          entries: current.entries.slice(0, event.len),
          ...(current.entryTimestamps ? { entryTimestamps: current.entryTimestamps.slice(0, event.len) } : {}),
          ...(current.entryOrigins ? { entryOrigins: current.entryOrigins.slice(0, event.len) } : {}),
          contentVersion: null,
        },
      },
    };
  }
  if (event.type === "state") {
    const current = detailsOf(state.details, event.threadId);
    return {
      details: { ...state.details, [event.threadId]: { ...current, state: event.state } },
    };
  }

  const env = state.environments[hostId] ?? emptyEnvironment(hostId);
  const update = (patch: Partial<EnvironmentState>, rebuild: { threads?: boolean; projects?: boolean } = {}) =>
    projectEnvironments(state, { ...state.environments, [hostId]: { ...env, ...patch } }, { threads: false, projects: false, ...rebuild });

  switch (event.type) {
    case "thread":
      return withThread(state, hostId, event.thread, event.seq);
    case "threadRemoved": {
      const threads = without(env.threads, event.id);
      const lastSeq = event.seq > 0 ? Math.max(env.lastSeq ?? 0, event.seq) : env.lastSeq;
      const environments = { ...state.environments, [hostId]: { ...env, lastSeq, threads } };
      return {
        details: without(state.details, event.id),
        openThreads: state.openThreads.includes(event.id)
          ? state.openThreads.filter((id) => id !== event.id)
          : state.openThreads,
        ...(Object.keys(environments).length === 1
          ? { environments, threads: without(state.threads, event.id), threadHosts: without(state.threadHosts, event.id) }
          : projectEnvironments(state, environments, { projects: false })),
      };
    }
    case "projects":
      return update({ projects: event.projects, lastSeq: event.seq > 0 ? Math.max(env.lastSeq ?? 0, event.seq) : env.lastSeq }, { projects: true });
    case "harnesses":
      return update({ harnesses: event.harnesses });
    case "usage":
      return update({ usage: event.windows });
    case "settings":
      return update({ settings: event.settings });
    case "peers": {
      const access = event.access ?? env.access ?? "full";
      const applied = applyPeerList(state.environments, hostId, access, event.peers, env.isLocal, env.claims);
      const nextEnv = applied.updated;
      // A peer list carries the sessions of the hosts it names; skip full rebuild on heartbeat-only updates.
      return projectEnvironments(state, applied.environments, {
        threads: applied.clearedOther || env.peers.length === 0 || peersAffectThreads(env.peers, nextEnv.peers),
        projects: false,
      });
    }
    case "update":
      return update({ update: event.update });
    default:
      return {};
  }
}

/**
 * Optimistically patches one thread summary in both `threads` and its owning environment, returning a rollback
 * function that restores the previous snapshot if the host rejects the mutation.
 */
export function patchThreadOptimistic(
  id: string,
  patch: Partial<ThreadSummary> | ((current: ThreadSummary) => ThreadSummary),
): (() => void) | null {
  const prev = useAppStore.getState().threads[id];
  if (prev === undefined) return null;
  const next = typeof patch === "function" ? patch(prev) : { ...prev, ...patch };
  optimisticSummaries.add(next);
  writeThread(id, next);
  return () => {
    optimisticSummaries.delete(next);
    if (useAppStore.getState().threads[id] === next) writeThread(id, prev);
  };
}

/** Takes a session out of both lists at once, returning what puts it back if the host does not delete it. */
export function removeThreadOptimistic(id: string): (() => void) | null {
  const { threads, threadHosts } = useAppStore.getState();
  const prev = threads[id];
  const owner = threadHosts[id];
  if (prev === undefined) return null;
  writeThread(id, undefined);
  return () => {
    if (useAppStore.getState().threads[id] !== undefined) return;
    // The lists may have been rebuilt without the session meanwhile, which forgets whose it is.
    if (owner !== undefined) useAppStore.setState((state) => ({ threadHosts: { ...state.threadHosts, [id]: owner } }));
    writeThread(id, prev, true);
  };
}

/** One session's summary in `threads` and in its owner's list, or gone from both; `add` lists it where the owner has none. */
function writeThread(id: string, thread: ThreadSummary | undefined, add = false): void {
  const edit = (threads: Record<string, ThreadSummary>) => (thread === undefined ? without(threads, id) : { ...threads, [id]: thread });
  useAppStore.setState((state) => {
    const env = state.environments[state.threadHosts[id] ?? ""];
    return {
      threads: edit(state.threads),
      ...(env && (add || env.threads[id]) ? { environments: { ...state.environments, [env.id]: { ...env, threads: edit(env.threads) } } } : {}),
    };
  });
}

/** Optimistically updates a thread's `ThreadState` (queue, pending requests, mode, etc.) with rollback on failure. */
export function patchThreadStateOptimistic(
  id: string,
  updater: (current: ThreadState) => ThreadState,
): (() => void) | null {
  const detail = useAppStore.getState().details[id];
  const prev = detail?.state ?? null;
  if (detail === undefined || prev === null) return null;
  const next = updater(prev);
  useAppStore.setState((state) => {
    const cur = state.details[id];
    if (cur === undefined) return {};
    return { details: { ...state.details, [id]: { ...cur, state: next } } };
  });
  return () => {
    useAppStore.setState((state) => {
      const cur = state.details[id];
      if (cur === undefined || cur.state !== next) return {};
      return { details: { ...state.details, [id]: { ...cur, state: prev } } };
    });
  };
}

export const useAppStore = createAppStore();

/** Goes by what each computer reported, or no more, after the user settled a dispute or a computer's access changed. */
export function refreshVisiblePeers(): void {
  useAppStore.setState((state) => {
    const seen = visiblePeers(state.environments);
    return seen.changed ? projectEnvironments(state, seen.environments, { projects: false }) : state;
  });
}

/** Lists the sessions again after what this device keeps of them changed. */
export function refreshReplicas(): void {
  useAppStore.setState((state) => projectEnvironments(state, state.environments, { projects: false }));
}
