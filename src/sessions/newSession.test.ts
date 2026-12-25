import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { Project } from "@/protocol/Project";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { Welcome } from "@/protocol/Welcome";
import { useSelection } from "@/runtime/selection";
import { useAppStore, type EnvironmentState } from "@/runtime/store";

import { resolveNewSessionTarget, startNewSession, useNewSessionTarget } from "./newSession";

function project(id: string, addedAt = 1): Project {
  return { id, name: id, path: `/work/${id}`, branch: "main", remote: null, trusted: true, addedAt };
}

function thread(id: string, projectId: string | null, lastActivity: number): ThreadSummary {
  return {
    id, projectId, cwd: `/work/${projectId ?? "none"}`, title: id, harness: "claude", model: null,
    effort: null, permission: null, status: "idle", statusReason: null, createdAt: 1, lastActivity,
    lastVisitedAt: null, snoozedUntil: null, pinnedAt: null, closedAt: null, position: null,
    parentId: null, side: false, worktree: null, tokens: 0, costUsd: null, context: null, native: false,
  };
}

function env(id: string, overrides: Partial<EnvironmentState> = {}): EnvironmentState {
  return {
    id, name: id, url: "", address: null, isLocal: false, status: "open", welcome: null,
    projects: [], threads: {}, harnesses: [], usage: [], settings: null, peers: [], ...overrides,
  };
}

function welcome(projects: Project[]): Welcome {
  return {
    host: {
      environmentId: "host-1",
      hostName: "host-1",
      address: null,
      protocolVersion: 2,
      version: "1.0.0",
      capabilities: [],
      pairingOpen: false,
      machine: null,
    },
    home: "/work",
    projects,
    threads: [],
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    seq: 1,
  };
}

const projA = project("proj-a");
const projB = project("proj-b", 2);

function input(overrides: Partial<Parameters<typeof resolveNewSessionTarget>[0]> = {}) {
  return {
    environments: {
      "host-1": env("host-1", { isLocal: true, projects: [projA, projB] }),
      "host-2": env("host-2", { projects: [project("proj-c", 3)] }),
    },
    primaryHostId: "host-1",
    allProjects: [projA, projB, project("proj-c", 3)],
    allThreads: {},
    preferredHostId: null,
    preferredProjectId: null,
    ...overrides,
  };
}

describe("resolveNewSessionTarget — sticky preferences", () => {
  it("keeps a picked host even while its environment is missing", () => {
    const resolved = resolveNewSessionTarget(input({ preferredHostId: "host-gone" }));
    expect(resolved.hostId).toBe("host-gone");
    expect(resolved.env).toBeUndefined();
  });

  it("shows no projects for a missing picked host rather than another host's", () => {
    const resolved = resolveNewSessionTarget(input({ preferredHostId: "host-gone" }));
    expect(resolved.projects).toEqual([]);
    expect(resolved.project).toBeNull();
    expect(resolved.cwd).toBeNull();
  });

  it("keeps a picked project even while it is not in the host's current project list", () => {
    const resolved = resolveNewSessionTarget(
      input({ preferredHostId: "host-1", preferredProjectId: "proj-removed" }),
    );
    expect(resolved.projectId).toBe("proj-removed");
    expect(resolved.project).toBeNull();
  });

  it("keeps a picked project when its host reconnects with a stale list", () => {
    // Host-1 initially has proj-a and proj-b; the user picks proj-a. On reconnect the welcome
    // replaces the list — proj-a is momentarily absent. The target must not silently move.
    const resolved = resolveNewSessionTarget(
      input({
        environments: { "host-1": env("host-1", { isLocal: true, projects: [projB] }) },
        preferredHostId: "host-1",
        preferredProjectId: "proj-a",
      }),
    );
    expect(resolved.hostId).toBe("host-1");
    expect(resolved.projectId).toBe("proj-a");
    expect(resolved.project).toBeNull();
  });

  it("falls back to the primary host when no host was picked", () => {
    const resolved = resolveNewSessionTarget(input());
    expect(resolved.hostId).toBe("host-1");
  });

  it("falls back to the most recent project when no project was picked", () => {
    const resolved = resolveNewSessionTarget(
      input({
        allThreads: { t1: thread("t1", "proj-b", 10) },
        environments: {
          "host-1": env("host-1", {
            isLocal: true,
            projects: [projA, projB],
            threads: { t1: thread("t1", "proj-b", 10) },
          }),
        },
      }),
    );
    expect(resolved.projectId).toBe("proj-b");
  });

  it("does not switch host when a peer wake-up changes which host is primary", () => {
    // No explicit host picked; primary is host-1. A peer (host-2) wakes up and becomes primary.
    // With no explicit preference the target follows the primary — but once the user picks a
    // project on host-1, the derived host is latched and the wake-up must not move it.
    const beforeWake = resolveNewSessionTarget(input({ preferredProjectId: "proj-a" }));
    expect(beforeWake.hostId).toBe("host-1");

    // Simulate: user picked proj-a, store derived host-1. Peer wakes, primary moves to host-2.
    const afterWake = resolveNewSessionTarget(
      input({ primaryHostId: "host-2", preferredHostId: "host-1", preferredProjectId: "proj-a" }),
    );
    expect(afterWake.hostId).toBe("host-1");
    expect(afterWake.projectId).toBe("proj-a");
  });
});

describe("useNewSessionTarget store", () => {
  beforeEach(() => {
    useNewSessionTarget.setState({ hostId: null, projectId: null, explicitHost: false, explicitProject: false, attachmentHostId: null, picked: {} });
    useAppStore.setState({ projectHosts: { "proj-a": "host-1", "proj-b": "host-1" } });
  });

  it("pick() stores chip choices and derives the host from the project", () => {
    useNewSessionTarget.getState().pick({ projectId: "proj-a", model: "large", permission: "auto" }, null);
    const state = useNewSessionTarget.getState();
    expect(state.projectId).toBe("proj-a");
    expect(state.hostId).toBe("host-1");
    expect(state.picked.model).toBe("large");
    expect(state.picked.permission).toBe("auto");
  });

  it("pick() without projectId only updates picked", () => {
    useNewSessionTarget.getState().pick({ model: "small" }, "host-1");
    const state = useNewSessionTarget.getState();
    expect(state.projectId).toBeNull();
    expect(state.picked.model).toBe("small");
  });

  it("picked survives across store reads (navigation)", () => {
    useNewSessionTarget.getState().pick({ model: "large", permission: "full-access" }, "host-1");
    // Simulate unmount/remount: the store persists, component state would not.
    const state = useNewSessionTarget.getState();
    expect(state.picked.model).toBe("large");
    expect(state.picked.permission).toBe("full-access");
  });

  it("setHost() clears the project and picked choices", () => {
    useNewSessionTarget.getState().pick({ projectId: "proj-a", model: "large" }, null);
    useNewSessionTarget.getState().setHost("host-2");
    const state = useNewSessionTarget.getState();
    expect(state.hostId).toBe("host-2");
    expect(state.projectId).toBeNull();
    expect(state.picked).toEqual({});
  });

  it("remapHost() re-keys the target host after a welcome renamed it", () => {
    useNewSessionTarget.getState().pick({ projectId: "proj-a" }, null);
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");
    useNewSessionTarget.getState().remapHost("host-1", "host-1-real");
    expect(useNewSessionTarget.getState().hostId).toBe("host-1-real");
    expect(useNewSessionTarget.getState().projectId).toBe("proj-a");
  });

  it("remapHost() is a no-op for a different host", () => {
    useNewSessionTarget.getState().setHost("host-2");
    useNewSessionTarget.getState().remapHost("host-1", "host-1-real");
    expect(useNewSessionTarget.getState().hostId).toBe("host-2");
  });

  it("clearPicked() resets chip choices but keeps the target", () => {
    useNewSessionTarget.getState().pick({ projectId: "proj-a", model: "large" }, null);
    useNewSessionTarget.getState().clearPicked();
    const state = useNewSessionTarget.getState();
    expect(state.picked).toEqual({});
    expect(state.projectId).toBe("proj-a");
    expect(state.hostId).toBe("host-1");
  });
});

describe("useNewSessionTarget — stabilizes derived defaults", () => {
  beforeEach(() => {
    useNewSessionTarget.setState({ hostId: null, projectId: null, explicitHost: false, explicitProject: false, attachmentHostId: null, picked: {} });
    useSelection.setState({ threadId: null });
    useAppStore.setState({
      environments: {
        "host-1": env("host-1", {
          isLocal: true,
          projects: [projA, projB],
          threads: { t1: thread("t1", "proj-a", 10) },
        }),
      },
      primaryHostId: "host-1",
      projects: [projA, projB],
      threads: { t1: thread("t1", "proj-a", 10) },
      threadHosts: { t1: "host-1" },
      projectHosts: { "proj-a": "host-1", "proj-b": "host-1" },
    });
  });

  afterEach(() => {
    useNewSessionTarget.setState({ hostId: null, projectId: null, explicitHost: false, explicitProject: false, attachmentHostId: null, picked: {} });
    useAppStore.setState({ environments: {}, projects: [], threads: {}, threadHosts: {}, projectHosts: {}, primaryHostId: null });
  });

  it("latches the fallback project so thread activity on another device cannot move it", () => {
    expect(useNewSessionTarget.getState().projectId).toBe("proj-a");
    useAppStore.getState().applyEnvironmentEvent("host-1", {
      type: "thread",
      seq: 1,
      thread: thread("t2", "proj-b", 20),
    });
    expect(useNewSessionTarget.getState().projectId).toBe("proj-a");
  });

  it("latches the fallback host so a peer becoming primary cannot move the target", () => {
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");
    useAppStore.setState((state) => ({
      environments: {
        ...state.environments,
        "host-2": env("host-2", { projects: [project("proj-c", 3)] }),
      },
      primaryHostId: "host-2",
      projects: [...state.projects, project("proj-c", 3)],
    }));
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");
    expect(useNewSessionTarget.getState().projectId).toBe("proj-a");
  });

  it("re-resolves the default project after switching device", () => {
    useAppStore.setState((state) => ({
      environments: {
        ...state.environments,
        "host-2": env("host-2", {
          projects: [project("proj-c", 3)],
          threads: { t2: thread("t2", "proj-c", 20) },
        }),
      },
    }));
    useNewSessionTarget.getState().setHost("host-2");
    expect(useNewSessionTarget.getState().hostId).toBe("host-2");
    expect(useNewSessionTarget.getState().projectId).toBe("proj-c");
  });

  it("re-derives an auto-latched target when its device disconnects", () => {
    useAppStore.setState((state) => ({
      environments: {
        ...state.environments,
        "host-2": env("host-2", {
          projects: [project("proj-c", 3)],
          threads: { t2: thread("t2", "proj-c", 20) },
        }),
      },
      projects: [...state.projects, project("proj-c", 3)],
      threads: { ...state.threads, t2: thread("t2", "proj-c", 20) },
      threadHosts: { ...state.threadHosts, t2: "host-2" },
    }));
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");

    useAppStore.getState().removeEnvironment("host-1");
    const target = useNewSessionTarget.getState();
    expect(target.hostId).toBe("host-2");
    expect(target.projectId).toBe("proj-c");
    expect(target.explicitHost).toBe(false);
  });

  it("keeps an explicitly picked device even after it disconnects", () => {
    useNewSessionTarget.getState().setHost("host-1");
    expect(useNewSessionTarget.getState().explicitHost).toBe(true);

    useAppStore.getState().removeEnvironment("host-1");
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");
    expect(useNewSessionTarget.getState().projectId).toBe("proj-a");
  });

  it("startNewSession clears a stale auto-latched host that is no longer connected", () => {
    useAppStore.setState((state) => ({
      environments: {
        ...state.environments,
        "host-2": env("host-2", { projects: [project("proj-c", 3)] }),
      },
      projects: [...state.projects, project("proj-c", 3)],
    }));
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");

    useSelection.setState({ threadId: "t1" });
    useAppStore.getState().removeEnvironment("host-1");
    // While a session is selected, removing the host does not re-derive the Home target.
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");

    startNewSession(null);
    expect(useNewSessionTarget.getState().hostId).toBe("host-2");
    expect(useNewSessionTarget.getState().projectId).toBe("proj-c");
  });

  it("startNewSession keeps the attachment-pinned device after it disconnects", () => {
    useAppStore.setState((state) => ({
      environments: {
        ...state.environments,
        "host-2": env("host-2", { projects: [project("proj-c", 3)] }),
      },
      projects: [...state.projects, project("proj-c", 3)],
    }));
    useNewSessionTarget.getState().setAttachmentsHost("host-1");
    useAppStore.getState().removeEnvironment("host-1");
    expect(useNewSessionTarget.getState().hostId).toBe("host-1");

    startNewSession(null);
    const target = useNewSessionTarget.getState();
    expect(target.hostId).toBe("host-1");
    expect(target.attachmentHostId).toBe("host-1");
  });

  it("re-derives an auto-latched project when a refreshed host omits it", () => {
    expect(useNewSessionTarget.getState().projectId).toBe("proj-a");
    useAppStore.setState((state) => ({
      environments: {
        "host-1": { ...state.environments["host-1"]!, projects: [projB], welcome: welcome([projB]) },
      },
      projects: [projB],
      projectHosts: { "proj-b": "host-1" },
    }));
    const target = useNewSessionTarget.getState();
    expect(target.projectId).toBe("proj-b");
    expect(target.explicitProject).toBe(false);
  });

  it("keeps an explicitly picked project when a refreshed host omits it", () => {
    useNewSessionTarget.getState().pick({ projectId: "proj-a" }, "host-1");
    expect(useNewSessionTarget.getState().explicitProject).toBe(true);
    useAppStore.setState((state) => ({
      environments: {
        "host-1": { ...state.environments["host-1"]!, projects: [projB], welcome: welcome([projB]) },
      },
      projects: [projB],
      projectHosts: { "proj-b": "host-1" },
    }));
    expect(useNewSessionTarget.getState().projectId).toBe("proj-a");
  });
});
