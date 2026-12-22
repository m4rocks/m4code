import { create } from "zustand";

import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { Event } from "@/protocol/Event";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { Project } from "@/protocol/Project";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { UsageWindow } from "@/protocol/UsageWindow";
import type { Welcome } from "@/protocol/Welcome";

import { appendTo } from "./eventBatch";
import type { ConnectionStatus } from "./rpc";
import { reachableSocketUrl, useHosts } from "./hosts";
import { pendingArchiveApplies, pendingArchives, rememberedHosts, replicas, replicaFor, type RememberedHost } from "./sessionCache";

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
  peers: PeerSummary[];
}

/**
 * Why a session's desktop cannot be reached from here: it is down; it is up but this page cannot open its address (an
 * HTTPS page and a desktop without Tailscale HTTPS); or it is up and reachable, but this client is not connected to it.
 */
export type HostAway = "offline" | "needsHttps" | "notConnected";

/** A desktop that owns listed sessions but that this client is not connected to. */
export interface RemoteHost {
  name: string;
  away: HostAway;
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
  /** Thread ids whose conversation this client holds; re-fetched after a reconnect. */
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

  setStatus: (status: ConnectionStatus) => void;
  applyWelcome: (welcome: Welcome) => void;
  applyEvent: (event: Event) => void;
  setDetails: (id: string, detail: ThreadDetail) => void;
  dropDetails: (id: string) => void;
  openThread: (id: string) => void;
  closeThread: (id: string) => void;

  upsertEnvironment: (env: Partial<EnvironmentState> & { id: string }) => void;
  removeEnvironment: (id: string) => void;
  setEnvironmentStatus: (hostId: string, status: ConnectionStatus) => void;
  applyEnvironmentWelcome: (
    hostId: string,
    welcome: Welcome,
    meta?: { url?: string; isLocal?: boolean; address?: string | null },
  ) => void;
  applyEnvironmentEvent: (hostId: string, event: Event) => void;
  setPrimaryHost: (hostId: string | null) => void;
  setActiveSessionHost: (hostId: string | null) => void;
}

/** Whether a host's sessions cannot be reached from here: its socket dropped, or never opened after the first try. */
export function hostOffline(status: ConnectionStatus): boolean {
  return status === "reconnecting" || status === "offline";
}

const DEFAULT_ENV_ID = "local";

function indexThreads(threads: ThreadSummary[]): Record<string, ThreadSummary> {
  const out: Record<string, ThreadSummary> = {};
  for (const thread of threads) out[thread.id] = thread;
  return out;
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
  };
}

/** Projects per-host environments into the merged workspace views used throughout the UI. */
function projectEnvironments(
  environments: Record<string, EnvironmentState>,
  primaryHostId: string | null,
  prev?: Pick<AppState, "projects" | "threads" | "threadHosts" | "projectHosts" | "remoteHosts">,
  rebuild: { threads?: boolean; projects?: boolean } = { threads: true, projects: true },
): Pick<
  AppState,
  | "status"
  | "welcome"
  | "projects"
  | "threads"
  | "harnesses"
  | "usage"
  | "settings"
  | "threadHosts"
  | "projectHosts"
  | "remoteHosts"
  | "primaryHostId"
> {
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

  const rebuildThreads = prev === undefined || rebuild.threads !== false;
  const rebuildProjects = prev === undefined || rebuild.projects !== false;

  let threads = prev?.threads ?? {};
  let threadHosts = prev?.threadHosts ?? {};
  let remoteHosts = prev?.remoteHosts ?? {};
  let projects = prev?.projects ?? [];
  let projectHosts = prev?.projectHosts ?? {};

  if (rebuildThreads || rebuildProjects) {
    // Local environment first so ordering stays predictable across updates.
    const ordered =
      list.length <= 1
        ? list
        : [...list].sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name));
    if (rebuildThreads) {
      threads = {};
      threadHosts = {};
      for (const env of ordered) {
        if (hostOffline(env.status)) continue;
        for (const thread of Object.values(env.threads)) {
          threads[thread.id] = thread;
          threadHosts[thread.id] = env.id;
        }
      }
      // A host with no live list of its own, being away or out of this client's reach, keeps its sessions listed: as a
      // linked desktop last heard them, else as this client last saw them.
      remoteHosts = {};
      // A desktop this client disconnected from stays out, as it does from auto-connect.
      const dismissed = new Set<string>(useHosts.getState().dismissedPeerIds);
      const fill = (hostId: string, name: string, list: readonly ThreadSummary[]) => {
        const env = environments[hostId];
        if ((env?.welcome && !hostOffline(env.status)) || dismissed.has(hostId) || list.length === 0) return;
        if (environments[hostId] === undefined) remoteHosts[hostId] = { name, away: "offline" };
        const pending = pendingArchives(hostId);
        for (const summary of list) {
          const replica = replicaFor(hostId, summary.id);
          if (replica?.summary === null) continue;
          const choice = pending.find((row) => pendingArchiveApplies(row, hostId, summary));
          const thread = choice
            ? { ...summary, archivedAt: choice.archivedAt, ...(choice.archivedAt === null ? {} : { snoozedUntil: null }) }
            : summary;
          const current = threads[thread.id];
          if (current && (threadHosts[thread.id] !== hostId || current.lastActivity >= thread.lastActivity)) continue;
          threads[thread.id] = STALE_BUSY.has(thread.status) ? { ...thread, status: "closed" } : thread;
          threadHosts[thread.id] = hostId;
        }
      };
      const cached = new Map<string, RememberedHost>();
      for (const row of replicas.values()) {
        if (!row.summary) continue;
        const host = cached.get(row.hostId) ?? { name: row.hostName, threads: [] };
        host.threads.push(row.summary);
        cached.set(row.hostId, host);
      }
      for (const [id, host] of cached) fill(id, host.name, host.threads);
      for (const env of ordered) {
        if (hostOffline(env.status)) fill(env.id, env.name, Object.values(env.threads));
        for (const peer of env.peers) fill(peer.hostId, peer.hostName, peer.threads ?? []);
      }
      for (const [id, host] of Object.entries(rememberedHosts())) fill(id, host.name, host.threads);
      for (const env of ordered) {
        for (const peer of env.peers) {
          const remote = remoteHosts[peer.hostId];
          if (remote === undefined || !peer.reachable) continue;
          if (reachableSocketUrl(peer.address) !== null) remote.away = "notConnected";
          else if (remote.away === "offline") remote.away = "needsHttps";
        }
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
    status: list.length === 0 ? "offline" : status,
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
  const next = entries.slice();
  if (index === next.length) next.push(entry);
  else next[index] = entry;
  return { entries: next, missed: false };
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

    setStatus: (status) =>
      set((state) => {
        const id = state.primaryHostId ?? DEFAULT_ENV_ID;
        if (Object.keys(state.environments).length === 0) {
          return state.status === status ? {} : { status };
        }
        const current = state.environments[id] ?? emptyEnvironment(id);
        if (current.status === status && state.environments[id] !== undefined) return {};
        const environments = { ...state.environments, [id]: { ...current, status } };
        return {
          environments,
          ...projectEnvironments(environments, state.primaryHostId, state, { threads: false, projects: false }),
        };
      }),

    applyWelcome: (welcome) =>
      set((state) => {
        const id = state.primaryHostId ?? welcome.host.environmentId ?? DEFAULT_ENV_ID;
        const current = state.environments[id] ?? emptyEnvironment(id);
        const updated: EnvironmentState = {
          ...current,
          id,
          name: welcome.host.hostName || current.name,
          address: welcome.host.address ?? current.address,
          welcome,
          projects: welcome.projects,
          threads: indexThreads(welcome.threads),
          harnesses: welcome.harnesses,
          usage: welcome.usage,
          settings: welcome.settings,
          peers: welcome.peers ?? [],
        };
        const environments = { ...state.environments, [id]: updated };
        return { environments, ...projectEnvironments(environments, id) };
      }),

    applyEvent: (event) =>
      set((state) => {
        const targetId =
          event.type === "thread"
            ? (state.threadHosts[event.thread.id] ?? state.primaryHostId ?? DEFAULT_ENV_ID)
            : event.type === "threadRemoved"
              ? (state.threadHosts[event.id] ?? state.primaryHostId ?? DEFAULT_ENV_ID)
              : (state.primaryHostId ?? DEFAULT_ENV_ID);
        return reduceEvent(state, targetId, event);
      }),

    upsertEnvironment: (env) =>
      set((state) => {
        const existing = state.environments[env.id] ?? emptyEnvironment(env.id);
        const next: EnvironmentState = { ...existing, ...env };
        const environments = { ...state.environments, [env.id]: next };
        const primary = next.isLocal ? next.id : state.primaryHostId;
        return { environments, ...projectEnvironments(environments, primary) };
      }),

    removeEnvironment: (id) =>
      set((state) => {
        if (!(id in state.environments)) return {};
        const removedThreads = new Set(Object.keys(state.environments[id]?.threads ?? {}));
        const environments = { ...state.environments };
        delete environments[id];
        const details = { ...state.details };
        for (const tid of removedThreads) delete details[tid];
        const openThreads = state.openThreads.filter((tid) => !removedThreads.has(tid));
        const primaryHostId = state.primaryHostId === id ? null : state.primaryHostId;
        const activeSessionHostId = state.activeSessionHostId === id ? null : state.activeSessionHostId;
        return {
          environments,
          details,
          openThreads,
          activeSessionHostId,
          ...projectEnvironments(environments, primaryHostId),
        };
      }),

    setEnvironmentStatus: (hostId, status) =>
      set((state) => {
        const added = state.environments[hostId] === undefined;
        const current = state.environments[hostId] ?? emptyEnvironment(hostId);
        if (current.status === status && !added) return {};
        const environments = { ...state.environments, [hostId]: { ...current, status } };
        return {
          environments,
          // A host now among the environments is no longer a remote one.
          ...projectEnvironments(environments, state.primaryHostId, state, { threads: added || hostOffline(current.status) !== hostOffline(status), projects: false }),
        };
      }),

    applyEnvironmentWelcome: (hostId, welcome, meta) =>
      set((state) => {
        const realId = welcome.host.environmentId || hostId;
        const existing = state.environments[realId] ?? state.environments[hostId] ?? emptyEnvironment(realId);
        const environments = { ...state.environments };
        if (hostId !== realId) delete environments[hostId];
        const isLocal = meta?.isLocal ?? existing.isLocal;
        const updated: EnvironmentState = {
          ...existing,
          id: realId,
          name: welcome.host.hostName || existing.name,
          url: meta?.url ?? existing.url,
          address: welcome.host.address ?? meta?.address ?? existing.address,
          isLocal,
          welcome,
          projects: welcome.projects,
          threads: indexThreads(welcome.threads),
          harnesses: welcome.harnesses,
          usage: welcome.usage,
          settings: welcome.settings,
          peers: welcome.peers ?? [],
        };
        environments[realId] = updated;
        const nextPrimary = isLocal
          ? realId
          : state.primaryHostId === hostId
            ? realId
            : state.primaryHostId;
        const nextActive = state.activeSessionHostId === hostId ? realId : state.activeSessionHostId;
        return {
          environments,
          activeSessionHostId: nextActive,
          ...projectEnvironments(environments, nextPrimary),
        };
      }),

    applyEnvironmentEvent: (hostId, event) => set((state) => reduceEvent(state, hostId, event)),

    setPrimaryHost: (hostId) =>
      set((state) => ({
        ...projectEnvironments(state.environments, hostId, state, { threads: false, projects: false }),
      })),

    setActiveSessionHost: (hostId) => set({ activeSessionHostId: hostId }),

    setDetails: (id, detail) =>
      set((state) => {
        const entryTimestamps = detail.entryTimestamps;
        const entryOrigins = detail.entryOrigins;
        const nextDetail: ThreadDetails = {
          entries: detail.entries,
          ...(entryTimestamps ? { entryTimestamps } : {}),
          ...(entryOrigins ? { entryOrigins } : {}),
          state: detail.state,
        };
        const hostId = state.threadHosts[id] ?? state.primaryHostId;
        if (hostId !== null && state.environments[hostId] !== undefined) {
          const env = state.environments[hostId];
          const environments = {
            ...state.environments,
            [hostId]: { ...env, threads: { ...env.threads, [detail.summary.id]: detail.summary } },
          };
          const sameOwner = state.threadHosts[detail.summary.id] === hostId;
          const singleEnv = Object.keys(environments).length === 1;
          if (sameOwner || singleEnv) {
            return {
              environments,
              details: { ...state.details, [id]: nextDetail },
              threads: { ...state.threads, [detail.summary.id]: detail.summary },
              ...(sameOwner ? {} : { threadHosts: { ...state.threadHosts, [detail.summary.id]: hostId } }),
            };
          }
          return {
            environments,
            details: { ...state.details, [id]: nextDetail },
            ...projectEnvironments(environments, state.primaryHostId, state, { threads: true, projects: false }),
          };
        }
        return {
          details: { ...state.details, [id]: nextDetail },
          threads: { ...state.threads, [detail.summary.id]: detail.summary },
        };
      }),

    dropDetails: (id) =>
      set((state) => {
        const details = { ...state.details };
        delete details[id];
        return { details };
      }),

    openThread: (id) =>
      set((state) => ({
        openThreads: state.openThreads.includes(id) ? state.openThreads : [...state.openThreads, id],
      })),

    closeThread: (id) =>
      set((state) => ({ openThreads: state.openThreads.filter((open) => open !== id) })),
  }));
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
    const prevTimestamps = current.entryTimestamps;
    let nextTimestamps = prevTimestamps;
    if (
      prevTimestamps === undefined ||
      prevTimestamps.length !== placed.entries.length ||
      prevTimestamps[event.index] === null
    ) {
      const copy = (prevTimestamps ?? []).slice(0, placed.entries.length);
      while (copy.length < placed.entries.length) {
        copy.push(null);
      }
      if (event.index >= (prevTimestamps?.length ?? 0) || copy[event.index] === null) {
        copy[event.index] = Date.now();
      }
      nextTimestamps = copy;
    }
    const prevOrigins = current.entryOrigins;
    let nextOrigins = prevOrigins;
    // An update of an entry that names no origin keeps the one it had: only a new message says how it came.
    if (
      prevOrigins === undefined ||
      prevOrigins.length !== placed.entries.length ||
      (event.origin !== undefined && prevOrigins[event.index] !== event.origin)
    ) {
      const copy = (prevOrigins ?? []).slice(0, placed.entries.length);
      while (copy.length < placed.entries.length) copy.push(null);
      if (event.origin !== undefined) copy[event.index] = event.origin;
      nextOrigins = copy;
    }
    return {
      details: {
        ...state.details,
        [event.threadId]: {
          ...current,
          entries: placed.entries,
          entryTimestamps: nextTimestamps,
          entryOrigins: nextOrigins,
        },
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
  if (
    event.type === "terminal" ||
    event.type === "terminalExit" ||
    event.type === "lsp" ||
    event.type === "lspExit" ||
    event.type === "filesChanged" ||
    event.type === "notify"
  ) {
    return {};
  }

  // If no environments exist yet (unit tests that set top-level fields directly), preserve direct-update behavior.
  const hasEnvs = Object.keys(state.environments).length > 0;
  if (!hasEnvs) {
    switch (event.type) {
      case "thread":
        return { threads: { ...state.threads, [event.thread.id]: event.thread } };
      case "threadRemoved": {
        const threads = { ...state.threads };
        delete threads[event.id];
        const details = { ...state.details };
        delete details[event.id];
        return { threads, details, openThreads: state.openThreads.filter((id) => id !== event.id) };
      }
      case "projects":
        return { projects: event.projects };
      case "harnesses":
        return { harnesses: event.harnesses };
      case "usage":
        return { usage: event.windows };
      case "settings":
        return { settings: event.settings };
      case "peers":
        return {};
    }
  }

  const env = state.environments[hostId] ?? emptyEnvironment(hostId);
  let nextEnv: EnvironmentState = env;
  let extra: Partial<AppState> = {};

  switch (event.type) {
    case "thread": {
      nextEnv = { ...env, threads: { ...env.threads, [event.thread.id]: event.thread } };
      const environments = { ...state.environments, [hostId]: nextEnv };
      const sameOwner = state.threadHosts[event.thread.id] === hostId;
      const singleEnv = Object.keys(environments).length === 1;
      if (sameOwner || singleEnv) {
        return {
          environments,
          threads: { ...state.threads, [event.thread.id]: event.thread },
          ...(sameOwner ? {} : { threadHosts: { ...state.threadHosts, [event.thread.id]: hostId } }),
        };
      }
      return {
        environments,
        ...projectEnvironments(environments, state.primaryHostId, state, { threads: true, projects: false }),
      };
    }
    case "threadRemoved": {
      const envThreads = { ...env.threads };
      delete envThreads[event.id];
      nextEnv = { ...env, threads: envThreads };
      const details = { ...state.details };
      delete details[event.id];
      const openThreads = state.openThreads.includes(event.id)
        ? state.openThreads.filter((id) => id !== event.id)
        : state.openThreads;
      extra = { details, openThreads };
      const environments = { ...state.environments, [hostId]: nextEnv };
      if (Object.keys(environments).length === 1) {
        const threads = { ...state.threads };
        delete threads[event.id];
        const threadHosts = { ...state.threadHosts };
        delete threadHosts[event.id];
        return { environments, ...extra, threads, threadHosts };
      }
      return {
        environments,
        ...extra,
        ...projectEnvironments(environments, state.primaryHostId, state, { threads: true, projects: false }),
      };
    }
    case "projects": {
      nextEnv = { ...env, projects: event.projects };
      const environments = { ...state.environments, [hostId]: nextEnv };
      return {
        environments,
        ...projectEnvironments(environments, state.primaryHostId, state, { threads: false, projects: true }),
      };
    }
    case "harnesses":
      nextEnv = { ...env, harnesses: event.harnesses };
      break;
    case "usage":
      nextEnv = { ...env, usage: event.windows };
      break;
    case "settings":
      nextEnv = { ...env, settings: event.settings };
      break;
    case "peers":
      nextEnv = { ...env, peers: event.peers };
      break;
  }

  const environments = { ...state.environments, [hostId]: nextEnv };
  return {
    environments,
    ...extra,
    // A peer list carries the sessions of the hosts it names.
    ...projectEnvironments(environments, state.primaryHostId, state, { threads: event.type === "peers", projects: false }),
  };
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
  const apply = (target: ThreadSummary) => {
    useAppStore.setState((state) => {
      const owner = state.threadHosts[id];
      const ownerEnv = owner ? state.environments[owner] : undefined;
      return {
        threads: { ...state.threads, [id]: target },
        ...(owner && ownerEnv?.threads[id]
          ? {
              environments: {
                ...state.environments,
                [owner]: { ...ownerEnv, threads: { ...ownerEnv.threads, [id]: target } },
              },
            }
          : {}),
      };
    });
  };
  apply(next);
  return () => {
    const current = useAppStore.getState().threads[id];
    if (current === next) apply(prev);
  };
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

export function refreshReplicas(): void {
  useAppStore.setState((state) => projectEnvironments(state.environments, state.primaryHostId, state, { projects: false }));
}
