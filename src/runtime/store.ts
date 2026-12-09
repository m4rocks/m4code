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

import type { ConnectionStatus } from "./rpc";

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
  /** Host currently targeted by the active session or new-session composer. */
  activeSessionHostId: string | null;
  /** Owning host id for every thread in `threads`. */
  threadHosts: Record<string, string>;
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
): Pick<
  AppState,
  "status" | "welcome" | "projects" | "threads" | "harnesses" | "usage" | "settings" | "threadHosts" | "projectHosts" | "primaryHostId"
> {
  const list = Object.values(environments);
  const resolvedPrimaryId =
    (primaryHostId !== null && environments[primaryHostId] !== undefined ? primaryHostId : null) ??
    list.find((env) => env.isLocal)?.id ??
    list.find((env) => env.status === "open")?.id ??
    list[0]?.id ??
    null;
  const primary = resolvedPrimaryId === null ? null : (environments[resolvedPrimaryId] ?? null);

  const threads: Record<string, ThreadSummary> = {};
  const threadHosts: Record<string, string> = {};
  const projects: Project[] = [];
  const projectHosts: Record<string, string> = {};
  const seenProjects = new Set<string>();

  // Local environment first so ordering stays predictable across updates.
  const ordered = [...list].sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name));
  for (const env of ordered) {
    for (const thread of Object.values(env.threads)) {
      threads[thread.id] = thread;
      threadHosts[thread.id] = env.id;
    }
    for (const project of env.projects) {
      if (seenProjects.has(project.id)) continue;
      seenProjects.add(project.id);
      projects.push(project);
      projectHosts[project.id] = env.id;
    }
  }

  let status: ConnectionStatus = "offline";
  if (list.some((env) => env.status === "open")) status = "open";
  else if (list.some((env) => env.status === "reconnecting")) status = "reconnecting";
  else if (list.some((env) => env.status === "connecting")) status = "connecting";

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
    activeSessionHostId: null,
    threadHosts: {},
    projectHosts: {},

    setStatus: (status) =>
      set((state) => {
        const id = state.primaryHostId ?? DEFAULT_ENV_ID;
        if (Object.keys(state.environments).length === 0) {
          return { status };
        }
        const current = state.environments[id] ?? emptyEnvironment(id);
        const environments = { ...state.environments, [id]: { ...current, status } };
        return { environments, ...projectEnvironments(environments, state.primaryHostId) };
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
        const current = state.environments[hostId] ?? emptyEnvironment(hostId);
        const environments = { ...state.environments, [hostId]: { ...current, status } };
        return { environments, ...projectEnvironments(environments, state.primaryHostId) };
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
      set((state) => ({ ...projectEnvironments(state.environments, hostId) })),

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
          return {
            environments,
            details: { ...state.details, [id]: nextDetail },
            ...projectEnvironments(environments, state.primaryHostId),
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
  // Detail events update the thread details map directly regardless of which environment sent them.
  if (event.type === "entry") {
    const current = detailsOf(state.details, event.threadId);
    const placed = placeEntry(current.entries, event.index, event.entry);
    if (placed.missed) return {};
    const prevTimestamps = current.entryTimestamps ?? [];
    const nextTimestamps = prevTimestamps.slice(0, placed.entries.length);
    while (nextTimestamps.length < placed.entries.length) {
      nextTimestamps.push(null);
    }
    if (event.index >= prevTimestamps.length || nextTimestamps[event.index] === null) {
      nextTimestamps[event.index] = Date.now();
    }
    const nextOrigins = (current.entryOrigins ?? []).slice(0, placed.entries.length);
    while (nextOrigins.length < placed.entries.length) nextOrigins.push(null);
    // An update of an entry that names no origin keeps the one it had: only a new message says how it came.
    if (event.origin !== undefined) nextOrigins[event.index] = event.origin;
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
    case "thread":
      nextEnv = { ...env, threads: { ...env.threads, [event.thread.id]: event.thread } };
      break;
    case "threadRemoved": {
      const threads = { ...env.threads };
      delete threads[event.id];
      nextEnv = { ...env, threads };
      const details = { ...state.details };
      delete details[event.id];
      extra = { details, openThreads: state.openThreads.filter((id) => id !== event.id) };
      break;
    }
    case "projects":
      nextEnv = { ...env, projects: event.projects };
      break;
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
  return { environments, ...extra, ...projectEnvironments(environments, state.primaryHostId) };
}

export const useAppStore = createAppStore();
