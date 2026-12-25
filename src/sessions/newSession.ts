import { create } from "zustand";

import { recentProjectId, type NewSessionDraft } from "@/composer/controls.logic";
import type { Project } from "@/protocol/Project";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { usePendingSends } from "@/runtime/pendingSends";
import { useSelection } from "@/runtime/selection";
import { orderEnvironments, useAppStore, type EnvironmentState } from "@/runtime/store";

/**
 * The device, project and chip choices the next session starts with. The Home composer reads this when no session
 * is selected, so the sidebar's "New session" button and the Home composer stay in sync. Choices survive navigation
 * within the app; a sent message or an explicit device switch clears them.
 */
interface NewSessionTarget {
  hostId: string | null;
  projectId: string | null;
  /** Explicit chip choices (harness, model, effort, permission, worktree) merged over the derived defaults. */
  picked: Partial<NewSessionDraft>;
  set: (projectId: string | null, hostId?: string | null) => void;
  setHost: (hostId: string | null) => void;
  pick: (patch: Partial<NewSessionDraft>, currentHostId: string | null) => void;
  clearPicked: () => void;
  /** Re-key the target host after a welcome renamed the environment id. */
  remapHost: (oldId: string, newId: string) => void;
}

export const useNewSessionTarget = create<NewSessionTarget>()((set) => ({
  hostId: null,
  projectId: null,
  picked: {},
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
  setHost: (hostId) => set({ hostId, projectId: null, picked: {} }),
  pick: (patch, currentHostId) =>
    set((current) => {
      const next = { ...current.picked, ...patch };
      if (patch.projectId !== undefined) {
        const derivedHost =
          patch.projectId !== null
            ? (useAppStore.getState().projectHosts[patch.projectId] ?? currentHostId ?? current.hostId)
            : current.hostId;
        return { ...current, picked: next, projectId: patch.projectId, hostId: derivedHost };
      }
      return { ...current, picked: next };
    }),
  clearPicked: () => set({ picked: {} }),
  remapHost: (oldId, newId) =>
    set((current) => (current.hostId === oldId ? { hostId: newId } : {})),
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
 *
 * An explicit choice is sticky: a preferred host or project the user picked stays the target even while that host
 * is reconnecting or its project list is stale, rather than silently substituting another. The resolved `env` or
 * `project` is undefined/null while the choice is unavailable, so callers can show it as such. Only a null
 * preference falls back to the primary host or the most recent project.
 */
export function resolveNewSessionTarget(input: {
  environments: Record<string, EnvironmentState>;
  primaryHostId: string | null;
  allProjects: Project[];
  allThreads: Record<string, ThreadSummary>;
  preferredHostId: string | null;
  preferredProjectId: string | null;
}): ResolvedNewSessionTarget {
  const orderedEnvironments = orderEnvironments(input.environments);
  // A host the user picked stays the target even while it is offline or reconnecting; only no preference at all
  // falls back to the primary host.
  const hostId =
    input.preferredHostId ??
    input.primaryHostId ??
    orderedEnvironments.find((e) => e.status === "open")?.id ??
    orderedEnvironments[0]?.id ??
    null;
  const env = hostId !== null ? input.environments[hostId] : undefined;
  // While a picked host is unavailable, show no projects rather than another host's — substituting would look like
  // the project switched on its own.
  const hostMissing = input.preferredHostId !== null && env === undefined;
  const projects = env ? env.projects : hostMissing ? [] : input.allProjects;
  const threads = env ? Object.values(env.threads) : hostMissing ? [] : Object.values(input.allThreads);
  // A project the user picked stays the target even while the host's project list is stale or the host is away.
  const projectId = input.preferredProjectId ?? recentProjectId(projects, threads);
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
  usePendingSends.getState().leaveStart();
  useSelection.getState().select(null);
}
