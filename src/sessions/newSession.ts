import { create } from "zustand";

import { recentProjectId } from "@/composer/controls.logic";
import type { Project } from "@/protocol/Project";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

/**
 * The device and project the next session starts on. The Home composer reads this when no session is selected, so
 * the sidebar's "New session" button, project filter, and device selector all stay in sync.
 */
interface NewSessionTarget {
  hostId: string | null;
  projectId: string | null;
  set: (projectId: string | null, hostId?: string | null) => void;
  setHost: (hostId: string | null) => void;
}

export const useNewSessionTarget = create<NewSessionTarget>()((set) => ({
  hostId: null,
  projectId: null,
  set: (projectId, hostId) =>
    set((current) => {
      const derivedHost =
        hostId !== undefined
          ? hostId
          : projectId !== null
            ? (useAppStore.getState().projectHosts[projectId] ?? current.hostId)
            : current.hostId;
      return { projectId, hostId: derivedHost };
    }),
  setHost: (hostId) => set({ hostId, projectId: null }),
}));

export interface ResolvedNewSessionTarget {
  orderedEnvironments: EnvironmentState[];
  hostId: string | null;
  env: EnvironmentState | undefined;
  projects: Project[];
  threads: ThreadSummary[];
  projectId: string | null;
  project: Project | null;
  cwd: string | null;
}

/**
 * Resolves the host and project a new session targets, so the Home composer, right sidebar actions and editor pane
 * always agree on the same folder and owning host.
 */
export function resolveNewSessionTarget(input: {
  environments: Record<string, EnvironmentState>;
  primaryHostId: string | null;
  allProjects: Project[];
  allThreads: Record<string, ThreadSummary>;
  preferredHostId: string | null;
  preferredProjectId: string | null;
}): ResolvedNewSessionTarget {
  const orderedEnvironments = Object.values(input.environments).sort(
    (a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name),
  );
  const hostId =
    input.preferredHostId !== null && input.environments[input.preferredHostId] !== undefined
      ? input.preferredHostId
      : (input.primaryHostId ??
        orderedEnvironments.find((e) => e.status === "open")?.id ??
        orderedEnvironments[0]?.id ??
        null);
  const env = hostId !== null ? input.environments[hostId] : undefined;
  const projects = env ? env.projects : input.allProjects;
  const threads = env ? Object.values(env.threads) : Object.values(input.allThreads);
  const projectId =
    input.preferredProjectId !== null && projects.some((p) => p.id === input.preferredProjectId)
      ? input.preferredProjectId
      : recentProjectId(projects, threads);
  const project = projects.find((p) => p.id === projectId) ?? null;
  return {
    orderedEnvironments,
    hostId,
    env,
    projects,
    threads,
    projectId,
    project,
    cwd: project?.path ?? null,
  };
}

/** Shows Home with `projectId` (and optional `hostId`) as the destination; null is "pick there". */
export function startNewSession(projectId: string | null, hostId?: string | null): void {
  useNewSessionTarget.getState().set(projectId, hostId);
  useSelection.getState().select(null);
}
