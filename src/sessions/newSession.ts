import { create } from "zustand";

import { recentProjectId, type NewSessionDraft } from "@/composer/controls.logic";
import type { Project } from "@/protocol/Project";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { usePendingSends } from "@/runtime/pendingSends";
import { useSelection } from "@/runtime/selection";
import { hostOffline, orderEnvironments, useAppStore, type EnvironmentState } from "@/runtime/store";

/**
 * The device, project and chip choices the next session starts with. The Home composer reads this when no session
 * is selected, so the sidebar's "New session" button and the Home composer stay in sync. Choices survive navigation
 * within the app; a sent message or an explicit device switch clears them.
 */
interface NewSessionTarget {
  hostId: string | null;
  projectId: string | null;
  /** Whether the target host was picked explicitly by the user, rather than derived and latched for stability. */
  explicitHost: boolean;
  /** Whether the target project was picked explicitly by the user, rather than derived and latched for stability. */
  explicitProject: boolean;
  /** Host that owns newly uploaded draft attachments, kept pinned even if it disconnects until they are gone. */
  attachmentHostId: string | null;
  /** Explicit chip choices (harness, model, effort, permission, worktree) merged over the derived defaults. */
  picked: Partial<NewSessionDraft>;
  set: (projectId: string | null, hostId?: string | null) => void;
  setHost: (hostId: string | null) => void;
  pick: (patch: Partial<NewSessionDraft>, currentHostId: string | null) => void;
  setAttachmentsHost: (hostId: string | null) => void;
  clearPicked: () => void;
  /** Re-key the target host after a welcome renamed the environment id. */
  remapHost: (oldId: string, newId: string) => void;
}

/** Whether the environment exists and is connected, rather than removed or away. */
function hostConnected(hostId: string, environments: Record<string, EnvironmentState>): boolean {
  const env = environments[hostId];
  return env !== undefined && !hostOffline(env.status);
}

export const useNewSessionTarget = create<NewSessionTarget>()((set) => ({
  hostId: null,
  projectId: null,
  explicitHost: false,
  explicitProject: false,
  attachmentHostId: null,
  picked: {},
  set: (projectId, hostId) => {
    set((current) => {
      const app = useAppStore.getState();
      const attachmentHost = hostId === undefined ? current.attachmentHostId : null;
      if (projectId === null && hostId === undefined) {
        const keepHost =
          attachmentHost !== null ||
          (current.hostId !== null &&
            (current.explicitHost || hostConnected(current.hostId, app.environments)));
        return {
          projectId: null,
          explicitProject: false,
          hostId: attachmentHost ?? (keepHost ? current.hostId : null),
          explicitHost:
            attachmentHost !== null
              ? attachmentHost === current.hostId && current.explicitHost
              : keepHost && current.explicitHost,
        };
      }
      const derivedHost =
        hostId !== undefined
          ? hostId
          : attachmentHost !== null
            ? attachmentHost
            : projectId !== null
              ? (app.projectHosts[projectId] ?? current.hostId)
              : current.hostId;
      return {
        projectId,
        explicitProject: projectId !== null,
        hostId: derivedHost,
        explicitHost:
          hostId !== undefined
            ? hostId !== null
            : attachmentHost !== null
              ? attachmentHost === current.hostId && current.explicitHost
              : derivedHost !== null && derivedHost === current.hostId && current.explicitHost,
      };
    });
    stabilizeNewSessionTarget();
  },
  setHost: (hostId) => {
    set({
      hostId,
      projectId: null,
      explicitHost: hostId !== null,
      explicitProject: false,
      picked: {},
    });
    stabilizeNewSessionTarget();
  },
  pick: (patch, currentHostId) => {
    set((current) => {
      const next = { ...current.picked, ...patch };
      if (patch.projectId !== undefined) {
        const app = useAppStore.getState();
        const derivedHost =
          patch.projectId !== null
            ? (app.projectHosts[patch.projectId] ?? currentHostId ?? current.hostId)
            : current.hostId;
        return {
          ...current,
          picked: next,
          projectId: patch.projectId,
          explicitProject: patch.projectId !== null,
          hostId: derivedHost,
          explicitHost:
            patch.projectId !== null
              ? derivedHost !== null
              : derivedHost !== null && derivedHost === current.hostId && current.explicitHost,
        };
      }
      return { ...current, picked: next };
    });
    if (patch.projectId !== undefined) stabilizeNewSessionTarget();
  },
  setAttachmentsHost: (hostId) => {
    if (useNewSessionTarget.getState().attachmentHostId === hostId) return;
    set({ attachmentHostId: hostId });
    stabilizeNewSessionTarget();
  },
  clearPicked: () => set({ picked: {} }),
  remapHost: (oldId, newId) => {
    set((current) => (current.hostId === oldId ? { hostId: newId } : {}));
    stabilizeNewSessionTarget();
  },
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

/**
 * Latches a derived default host and project into the target once a host is ready and a project resolves. Without
 * this, `resolveNewSessionTarget` re-derives both from live environments and thread activity on every render, so
 * another device's session or a peer welcome can move the project out from under a message being written. Explicit
 * choices stay sticky; auto-latched ones stay stable only while their device stays connected, and re-derive once it
 * goes away. Null preferences still derive while data is loading.
 */
function stabilizeNewSessionTarget(): void {
  const target = useNewSessionTarget.getState();
  const app = useAppStore.getState();
  let hostId = target.hostId;
  let projectId = target.projectId;
  const patch: Partial<NewSessionTarget> = {};
  const attachmentPinned = hostId !== null && target.attachmentHostId === hostId;
  // An auto-latched device that disconnected or was removed must not stay pinned as a missing target. Its derived
  // project goes with it so the next connected device derives its own default. Draft attachments keep their upload
  // host pinned, so their IDs are not sent to another device while the user still holds them.
  if (
    hostId !== null &&
    !target.explicitHost &&
    !attachmentPinned &&
    !hostConnected(hostId, app.environments)
  ) {
    hostId = null;
    patch.hostId = null;
    patch.explicitHost = false;
    if (projectId !== null && !target.explicitProject) {
      projectId = null;
      patch.projectId = null;
      patch.explicitProject = false;
    }
  } else if (hostId === null && projectId !== null && !target.explicitProject) {
    projectId = null;
    patch.projectId = null;
    patch.explicitProject = false;
  }
  // A refreshed welcome with the target host open is authoritative about its projects: an auto-latched project it
  // no longer lists is gone, so derive the default again from the remaining ones. Explicit picks stay sticky.
  const latchedEnv = hostId !== null ? app.environments[hostId] : undefined;
  if (
    projectId !== null &&
    !target.explicitProject &&
    latchedEnv !== undefined &&
    latchedEnv.status === "open" &&
    latchedEnv.welcome !== null &&
    !latchedEnv.projects.some((project) => project.id === projectId)
  ) {
    projectId = null;
    patch.projectId = null;
    patch.explicitProject = false;
  }
  if (hostId !== null && projectId !== null) {
    if (Object.keys(patch).length > 0) useNewSessionTarget.setState(patch);
    return;
  }
  const primaryHostId =
    app.primaryHostId !== null && hostConnected(app.primaryHostId, app.environments)
      ? app.primaryHostId
      : null;
  const resolved = resolveNewSessionTarget({
    environments: app.environments,
    primaryHostId,
    allProjects: app.projects,
    allThreads: app.threads,
    preferredHostId: hostId,
    preferredProjectId: projectId,
  });
  // Wait for a connecting host to open or say hello before pinning it, so an empty first host does not block a
  // connected peer chosen by the store's primary resolution.
  const latchHost =
    hostId === null &&
    resolved.hostId !== null &&
    resolved.env !== undefined &&
    hostConnected(resolved.hostId, app.environments) &&
    (resolved.env.status === "open" || resolved.env.welcome !== null);
  if (latchHost) {
    patch.hostId = resolved.hostId;
    patch.explicitHost = false;
  }
  const effectiveHost = hostId ?? (latchHost ? resolved.hostId : null);
  const latchProject = projectId === null && resolved.projectId !== null && effectiveHost !== null;
  if (latchProject) {
    patch.projectId = resolved.projectId;
    patch.explicitProject = false;
  }
  if (Object.keys(patch).length === 0) return;
  useNewSessionTarget.setState(patch);
}

// While Home is showing, keep the resolved default stable as host syncs and session activity arrive.
useAppStore.subscribe(() => {
  if (useSelection.getState().threadId === null) stabilizeNewSessionTarget();
});
stabilizeNewSessionTarget();

/** Shows Home with `projectId` (and optional `hostId`) as the destination; null is "pick there". */
export function startNewSession(projectId: string | null, hostId?: string | null): void {
  useNewSessionTarget.getState().set(projectId, hostId);
  usePendingSends.getState().leaveStart();
  useSelection.getState().select(null);
}
