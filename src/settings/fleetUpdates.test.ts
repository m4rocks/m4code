import { describe, expect, it, vi, beforeEach } from "vite-plus/test";

import type { PeerSummary } from "@/protocol/PeerSummary";
import type { HarnessUpdateState, UpdateState } from "@/protocol/UpdateState";
import type { EnvironmentState } from "@/runtime/store";
import { api } from "@/runtime/api";

import {
  UPDATE_TONE_CLASS,
  canCancelDevice,
  canCancelHarness,
  canCheckDevice,
  canCheckDeviceAll,
  canInstallDevice,
  canInstallHarness,
  checkDeviceAllUpdates,
  fallbackUpdateState,
  fleetSummaryText,
  fleetUpdateCounts,
  harnessStatusSummary,
  installAllFleetUpdates,
  isActiveAppUpdate,
  isActiveDeviceUpdate,
  isActiveHarnessUpdate,
  isHarnessReadyToInstall,
  isReadyToInstall,
  checkAllFleetUpdates,
  newerStableVersion,
  planFleetActions,
  primaryDeviceAction,
  primaryHarnessAction,
  runHarnessUpdateAction,
  selectFleetUpdates,
  updateStatusSummary,
  type FleetDeviceUpdate,
} from "./fleetUpdates";

function update(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    canUpdate: true,
    version: "1.0.0",
    status: "idle",
    availableVersion: null,
    waitingSessions: 0,
    error: null,
    checkedAt: null,
    harnesses: [],
    ...overrides,
  };
}

function env(overrides: Partial<EnvironmentState> & Pick<EnvironmentState, "id" | "name">): EnvironmentState {
  return {
    url: "ws://127.0.0.1:8734",
    address: null,
    isLocal: false,
    status: "open",
    welcome: {
      host: {
        environmentId: overrides.id,
        hostName: overrides.name,
        address: null,
        protocolVersion: 2,
        version: "1.0.0",
        capabilities: ["harness-updates-v1"],
        pairingOpen: false,
        machine: null,
      },
      home: "/tmp",
      projects: [],
      threads: [],
      harnesses: [],
      usage: [],
      settings: null,
      peers: [],
      seq: 0,
    },
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    update: null,
    ...overrides,
  };
}

function peer(overrides: Partial<PeerSummary> & Pick<PeerSummary, "hostId" | "hostName">): PeerSummary {
  return {
    address: `https://${overrides.hostId}.example.ts.net:8734`,
    linked: true,
    reachable: true,
    lastReachedAt: null,
    lastError: null,
    viaHostId: null,
    machine: null,
    clients: [],
    threads: [],
    update: null,
    ...overrides,
  };
}

function device(overrides: Partial<FleetDeviceUpdate> = {}): FleetDeviceUpdate {
  return {
    hostId: "h1",
    hostName: "Host",
    isLocal: false,
    reachable: true,
    viaHostId: "h1",
    direct: true,
    autoResumeOnStartup: null,
    update: update(),
    harnesses: [],
    supportsHarnessUpdates: true,
    ...overrides,
  };
}

function harnessUpdate(overrides: Partial<HarnessUpdateState> = {}): HarnessUpdateState {
  return {
    harness: "claude",
    name: "Claude Code",
    current: "2.1.4",
    latest: null,
    canUpdate: true,
    selfUpdates: false,
    status: "idle",
    waitingSessions: 0,
    error: null,
    checkedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("fallbackUpdateState", () => {
  it("reports a non-updatable idle host", () => {
    expect(fallbackUpdateState("1.2.3")).toEqual({
      canUpdate: false,
      version: "1.2.3",
      status: "idle",
      availableVersion: null,
      waitingSessions: 0,
      error: null,
      checkedAt: null,
    });
  });

  it("defaults the version to empty", () => {
    expect(fallbackUpdateState().version).toBe("");
    expect(fallbackUpdateState(null).version).toBe("");
  });
});

describe("isReadyToInstall", () => {
  it("requires canUpdate, an available version, and ready or error status", () => {
    expect(isReadyToInstall(update({ status: "ready", availableVersion: "1.1.0" }))).toBe(true);
    expect(isReadyToInstall(update({ status: "error", availableVersion: "1.1.0" }))).toBe(true);
    expect(isReadyToInstall(update({ status: "ready", availableVersion: null }))).toBe(false);
    expect(isReadyToInstall(update({ status: "idle", availableVersion: "1.1.0" }))).toBe(false);
    expect(isReadyToInstall(update({ status: "error", availableVersion: null }))).toBe(false);
    expect(isReadyToInstall(update({ canUpdate: false, status: "ready", availableVersion: "1.1.0" }))).toBe(false);
  });
});

describe("UPDATE_TONE_CLASS", () => {
  it("maps every tone to a class", () => {
    expect(UPDATE_TONE_CLASS.busy).toBe("text-info");
    expect(UPDATE_TONE_CLASS.waiting).toBe("text-warning");
    expect(UPDATE_TONE_CLASS.ready).toBe("text-info");
    expect(UPDATE_TONE_CLASS.error).toBe("text-destructive");
    expect(UPDATE_TONE_CLASS.idle).toBe("text-muted-foreground");
    expect(UPDATE_TONE_CLASS.muted).toBe("text-muted-foreground");
  });
});

describe("selectFleetUpdates", () => {
  it("lists a directly connected environment with its own update state", () => {
    const environments = {
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update({ version: "1.0.0" }) }),
    };
    const result = selectFleetUpdates(environments, "local");
    expect(result).toHaveLength(1);
    expect(result[0]!.hostId).toBe("local");
    expect(result[0]!.direct).toBe(true);
    expect(result[0]!.viaHostId).toBe("local");
    expect(result[0]!.reachable).toBe(true);
    expect(result[0]!.update.version).toBe("1.0.0");
  });

  it("sorts the local host first, then alphabetically", () => {
    const environments = {
      zebra: env({ id: "zebra", name: "Zebra", update: update() }),
      local: env({ id: "local", name: "This Mac", isLocal: true, update: update() }),
      alpha: env({ id: "alpha", name: "Alpha", update: update() }),
    };
    const result = selectFleetUpdates(environments, "local");
    expect(result.map((d) => d.hostId)).toEqual(["local", "alpha", "zebra"]);
  });

  it("merges peers reported through an open environment", () => {
    const environments = {
      local: env({
        id: "local",
        name: "This Mac",
        isLocal: true,
        update: update(),
        peers: [peer({ hostId: "peer-1", hostName: "Peer One", update: update({ version: "1.0.1", status: "ready", availableVersion: "1.1.0" }) })],
      }),
    };
    const result = selectFleetUpdates(environments, "local");
    expect(result).toHaveLength(2);
    const peerDevice = result.find((d) => d.hostId === "peer-1")!;
    expect(peerDevice.hostName).toBe("Peer One");
    expect(peerDevice.direct).toBe(false);
    expect(peerDevice.viaHostId).toBe("local");
    expect(peerDevice.reachable).toBe(true);
    expect(peerDevice.update.status).toBe("ready");
    expect(peerDevice.update.availableVersion).toBe("1.1.0");
  });

  it("prefers a direct environment's update over a peer report for the same host", () => {
    const environments = {
      local: env({
        id: "local",
        name: "This Mac",
        isLocal: true,
        update: update(),
        peers: [peer({ hostId: "remote", hostName: "Remote", update: update({ version: "0.9.0" }) })],
      }),
      remote: env({ id: "remote", name: "Remote", update: update({ version: "1.0.0" }) }),
    };
    const result = selectFleetUpdates(environments, "local");
    const remote = result.find((d) => d.hostId === "remote")!;
    expect(remote.direct).toBe(true);
    expect(remote.update.version).toBe("1.0.0");
  });

  it("marks an offline direct environment unreachable but keeps its last update state", () => {
    const environments = {
      local: env({ id: "local", name: "This Mac", isLocal: true, status: "offline", update: update({ status: "ready", availableVersion: "1.1.0" }) }),
    };
    const result = selectFleetUpdates(environments, "local");
    expect(result[0]!.reachable).toBe(false);
    expect(result[0]!.update.status).toBe("ready");
    expect(result[0]!.viaHostId).toBeNull();
    expect(result[0]!.direct).toBe(false);
  });

  it("marks a peer unreachable when the environment linking it is offline", () => {
    const environments = {
      local: env({
        id: "local",
        name: "This Mac",
        isLocal: true,
        status: "offline",
        update: update(),
        peers: [peer({ hostId: "peer-1", hostName: "Peer One", update: update({ status: "ready", availableVersion: "1.1.0" }) })],
      }),
    };
    const result = selectFleetUpdates(environments, "local");
    const peerDevice = result.find((d) => d.hostId === "peer-1")!;
    expect(peerDevice.reachable).toBe(false);
    expect(peerDevice.viaHostId).toBeNull();
  });

  it("produces identical output regardless of environments key order", () => {
    // Host B is an offline direct env, but is also reachable as a linked peer through open host A.
    const envA = env({
      id: "a",
      name: "Alpha",
      isLocal: true,
      status: "open",
      update: update({ version: "1.0.0" }),
      peers: [peer({ hostId: "b", hostName: "Beta", linked: true, reachable: true, update: update({ version: "1.0.0", status: "ready", availableVersion: "1.1.0", checkedAt: 100 }) })],
    });
    const envB = env({
      id: "b",
      name: "Beta",
      status: "offline",
      update: update({ version: "1.0.0", status: "idle", checkedAt: 50 }),
    });

    const forward = selectFleetUpdates({ a: envA, b: envB }, "a");
    const reversed = selectFleetUpdates({ b: envB, a: envA }, "a");

    expect(reversed).toEqual(forward);
    // B should be reachable via A (the open env linking it), not marked offline.
    const beta = forward.find((d) => d.hostId === "b")!;
    expect(beta.reachable).toBe(true);
    expect(beta.viaHostId).toBe("a");
    expect(beta.direct).toBe(false);
    // The fresher update state (checkedAt: 100 from the peer report) wins over the offline direct's (checkedAt: 50).
    expect(beta.update.status).toBe("ready");
    expect(beta.update.checkedAt).toBe(100);
  });

  it("prefers the primary host as viaHostId when multiple open envs link the same peer", () => {
    const environments = {
      a: env({
        id: "a",
        name: "Alpha",
        isLocal: true,
        status: "open",
        update: update(),
        peers: [peer({ hostId: "c", hostName: "Charlie", linked: true, reachable: true })],
      }),
      b: env({
        id: "b",
        name: "Beta",
        status: "open",
        update: update(),
        peers: [peer({ hostId: "c", hostName: "Charlie", linked: true, reachable: true })],
      }),
    };
    const result = selectFleetUpdates(environments, "b");
    const charlie = result.find((d) => d.hostId === "c")!;
    expect(charlie.viaHostId).toBe("b");
  });
});

describe("updateStatusSummary", () => {
  it("shows Restarting when an installing host goes offline", () => {
    expect(updateStatusSummary(update({ status: "installing" }), false)).toEqual({ label: "Restarting…", tone: "busy" });
  });

  it("shows Offline for any other unreachable state", () => {
    expect(updateStatusSummary(update({ status: "ready", availableVersion: "1.1.0" }), false)).toEqual({ label: "Offline", tone: "muted" });
    expect(updateStatusSummary(update({ status: "idle" }), false)).toEqual({ label: "Offline", tone: "muted" });
  });

  it("shows App updates unavailable for a host that cannot update", () => {
    expect(updateStatusSummary(update({ canUpdate: false }), true)).toEqual({ label: "App updates unavailable", tone: "muted" });
  });

  it("shows Checking and Installing as busy", () => {
    expect(updateStatusSummary(update({ status: "checking" }), true)).toEqual({ label: "Checking…", tone: "busy" });
    expect(updateStatusSummary(update({ status: "installing" }), true)).toEqual({ label: "Installing…", tone: "busy" });
  });

  it("shows the waiting session count", () => {
    expect(updateStatusSummary(update({ status: "waitingForIdle", waitingSessions: 3 }), true)).toEqual({
      label: "Waiting for 3 sessions…",
      tone: "waiting",
    });
    expect(updateStatusSummary(update({ status: "waitingForIdle", waitingSessions: 1 }), true)).toEqual({
      label: "Waiting for 1 session…",
      tone: "waiting",
    });
    expect(updateStatusSummary(update({ status: "waitingForIdle", waitingSessions: 0 }), true)).toEqual({
      label: "Waiting until idle…",
      tone: "waiting",
    });
  });

  it("shows the ready version", () => {
    expect(updateStatusSummary(update({ status: "ready", availableVersion: "1.1.0" }), true)).toEqual({
      label: "v1.1.0 ready",
      tone: "ready",
    });
  });

  it("shows the error message", () => {
    expect(updateStatusSummary(update({ status: "error", error: "disk full" }), true)).toEqual({
      label: "disk full",
      tone: "error",
    });
    expect(updateStatusSummary(update({ status: "error" }), true)).toEqual({ label: "Update failed", tone: "error" });
  });

  it("shows Up to date after a check with nothing newer", () => {
    expect(updateStatusSummary(update({ status: "idle", checkedAt: 123 }), true)).toEqual({ label: "Up to date", tone: "idle" });
  });

  it("shows Not checked yet before the first check", () => {
    expect(updateStatusSummary(update({ status: "idle", checkedAt: null }), true)).toEqual({ label: "Not checked yet", tone: "muted" });
  });
});

describe("device guards", () => {
  it("canCheckDevice requires reachable, routed, updatable and not busy or deferred", () => {
    expect(canCheckDevice(device())).toBe(true);
    expect(canCheckDevice(device({ reachable: false }))).toBe(false);
    expect(canCheckDevice(device({ viaHostId: null }))).toBe(false);
    expect(canCheckDevice(device({ update: update({ canUpdate: false }) }))).toBe(false);
    expect(canCheckDevice(device({ update: update({ status: "checking" }) }))).toBe(false);
    expect(canCheckDevice(device({ update: update({ status: "installing" }) }))).toBe(false);
    expect(canCheckDevice(device({ update: update({ status: "waitingForIdle" }) }))).toBe(false);
  });

  it("canInstallDevice requires a ready or errored state with a version", () => {
    expect(canInstallDevice(device({ update: update({ status: "ready", availableVersion: "1.1.0" }) }))).toBe(true);
    expect(canInstallDevice(device({ update: update({ status: "error", availableVersion: "1.1.0" }) }))).toBe(true);
    expect(canInstallDevice(device({ update: update({ status: "ready", availableVersion: null }) }))).toBe(false);
    expect(canInstallDevice(device({ update: update({ status: "idle" }) }))).toBe(false);
    expect(canInstallDevice(device({ reachable: false, update: update({ status: "ready", availableVersion: "1.1.0" }) }))).toBe(false);
  });

  it("canCancelDevice requires waitingForIdle", () => {
    expect(canCancelDevice(device({ update: update({ status: "waitingForIdle", waitingSessions: 2 }) }))).toBe(true);
    expect(canCancelDevice(device({ update: update({ status: "ready", availableVersion: "1.1.0" }) }))).toBe(false);
    expect(canCancelDevice(device({ reachable: false, update: update({ status: "waitingForIdle" }) }))).toBe(false);
  });
});

describe("primaryDeviceAction", () => {
  it("returns exactly one mutually-exclusive action per state", () => {
    expect(primaryDeviceAction(device({ update: update({ status: "waitingForIdle" }) }))).toBe("cancel");
    expect(primaryDeviceAction(device({ update: update({ status: "ready", availableVersion: "1.1.0" }) }))).toBe("install");
    expect(primaryDeviceAction(device({ update: update({ status: "ready", availableVersion: null }) }))).toBeNull();
    expect(primaryDeviceAction(device({ update: update({ status: "error", availableVersion: "1.1.0" }) }))).toBe("retry");
    expect(primaryDeviceAction(device({ update: update({ status: "error", availableVersion: null }) }))).toBe("check");
    expect(primaryDeviceAction(device({ update: update({ status: "idle", checkedAt: 1 }) }))).toBe("check");
    expect(primaryDeviceAction(device({ update: update({ status: "checking" }) }))).toBeNull();
    expect(primaryDeviceAction(device({ update: update({ status: "installing" }) }))).toBeNull();
    expect(primaryDeviceAction(device({ update: update({ canUpdate: false }) }))).toBeNull();
    expect(primaryDeviceAction(device({ reachable: false }))).toBeNull();
    expect(primaryDeviceAction(device({ viaHostId: null }))).toBeNull();
  });
});

describe("fleetUpdateCounts", () => {
  it("counts each state", () => {
    const devices = [
      device({ hostId: "a", update: update({ status: "ready", availableVersion: "1.1.0" }) }),
      device({ hostId: "b", update: update({ status: "ready", availableVersion: "1.2.0" }) }),
      device({ hostId: "c", update: update({ status: "waitingForIdle", waitingSessions: 1 }) }),
      device({ hostId: "d", update: update({ status: "installing" }) }),
      device({ hostId: "e", update: update({ status: "idle", checkedAt: 1 }) }),
    ];
    const counts = fleetUpdateCounts(devices);
    expect(counts.readyCount).toBe(2);
    expect(counts.waitingCount).toBe(1);
    expect(counts.installingCount).toBe(1);
    // checkableCount uses canCheckDeviceAll — the same predicate as the dispatch plan. Ready and idle devices
    // are checkable (re-checking is harmless); waiting and installing are busy.
    expect(counts.checkableCount).toBe(3);
    expect(counts.hasActivity).toBe(true);
  });

  it("reports no activity when everything is idle", () => {
    const counts = fleetUpdateCounts([device({ update: update({ status: "idle" }) })]);
    expect(counts.hasActivity).toBe(false);
    expect(counts.readyCount).toBe(0);
  });

  it("counts errors in hasActivity", () => {
    const counts = fleetUpdateCounts([
      device({ update: update({ status: "error", error: "disk full" }) }),
    ]);
    expect(counts.errorCount).toBe(1);
    expect(counts.hasActivity).toBe(true);
    expect(counts.readyCount).toBe(0);
  });
});

describe("planFleetActions", () => {
  const readyUpdate = update({ status: "ready", availableVersion: "1.1.0" });

  it("dispatches each host exactly once in a mixed topology (A primary, B direct linked to A, C indirect via B)", () => {
    // A is primary and open, links B. B is directly connected and open, links C. C is only reachable via B.
    const environments = {
      a: env({
        id: "a",
        name: "Alpha",
        isLocal: true,
        status: "open",
        update: readyUpdate,
        peers: [peer({ hostId: "b", hostName: "Beta", linked: true, reachable: true })],
      }),
      b: env({
        id: "b",
        name: "Beta",
        status: "open",
        update: readyUpdate,
        peers: [peer({ hostId: "c", hostName: "Charlie", linked: true, reachable: true, update: readyUpdate })],
      }),
    };
    const devices = selectFleetUpdates(environments, "a");
    const plan = planFleetActions(devices, environments, "a", canInstallDevice);

    // Wave 1: C via B (indirect, non-primary forwarder)
    // Wave 2: (none — B is linked to primary A, so it's covered by wave 3)
    // Wave 3: batch installAll on A (covers B and A)
    expect(plan.waves).toHaveLength(2);
    expect(plan.waves[0]).toEqual([{ kind: "single", hostId: "b", targetHostId: "c" }]);
    expect(plan.waves[1]).toEqual([{ kind: "all", hostId: "a" }]);
  });

  it("dispatches direct non-primary hosts not linked to primary in wave 2", () => {
    const environments = {
      a: env({ id: "a", name: "Alpha", isLocal: true, status: "open", update: readyUpdate, peers: [] }),
      b: env({ id: "b", name: "Beta", status: "open", update: readyUpdate, peers: [] }),
    };
    const devices = selectFleetUpdates(environments, "a");
    const plan = planFleetActions(devices, environments, "a", canInstallDevice);

    // Wave 1: (none — no indirect peers)
    // Wave 2: B direct, not linked to A
    // Wave 3: batch on A
    expect(plan.waves).toHaveLength(2);
    expect(plan.waves[0]).toEqual([{ kind: "single", hostId: "b" }]);
    expect(plan.waves[1]).toEqual([{ kind: "all", hostId: "a" }]);
  });

  it("handles no primary host: all direct hosts in wave 2, indirect in wave 1, no wave 3", () => {
    const environments = {
      b: env({
        id: "b",
        name: "Beta",
        status: "open",
        update: readyUpdate,
        peers: [peer({ hostId: "c", hostName: "Charlie", linked: true, reachable: true, update: readyUpdate })],
      }),
    };
    const devices = selectFleetUpdates(environments, null);
    const plan = planFleetActions(devices, environments, null, canInstallDevice);

    expect(plan.waves).toHaveLength(2);
    expect(plan.waves[0]).toEqual([{ kind: "single", hostId: "b", targetHostId: "c" }]);
    expect(plan.waves[1]).toEqual([{ kind: "single", hostId: "b" }]);
  });

  it("handles primary not open: no wave 3", () => {
    const environments = {
      a: env({ id: "a", name: "Alpha", isLocal: true, status: "offline", update: readyUpdate, peers: [] }),
      b: env({ id: "b", name: "Beta", status: "open", update: readyUpdate, peers: [] }),
    };
    const devices = selectFleetUpdates(environments, "a");
    const plan = planFleetActions(devices, environments, "a", canInstallDevice);

    // A is offline (not eligible — canInstallDevice requires reachable), B is direct and open.
    expect(plan.waves).toHaveLength(1);
    expect(plan.waves[0]).toEqual([{ kind: "single", hostId: "b" }]);
  });

  it("returns no waves when nothing is eligible", () => {
    const environments = {
      a: env({ id: "a", name: "Alpha", isLocal: true, status: "open", update: update({ status: "idle" }), peers: [] }),
    };
    const devices = selectFleetUpdates(environments, "a");
    const plan = planFleetActions(devices, environments, "a", canInstallDevice);
    expect(plan.waves).toHaveLength(0);
  });
});

describe("checkAllFleetUpdates", () => {
  const readyUpdate = update({ status: "ready", availableVersion: "1.1.0" });

  it("dispatches each host exactly once in a mixed topology", async () => {
    const checkUpdateSpy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    const checkAllSpy = vi.spyOn(api, "checkAllUpdates").mockResolvedValue({});

    const environments = {
      a: env({
        id: "a",
        name: "Alpha",
        isLocal: true,
        status: "open",
        update: readyUpdate,
        peers: [peer({ hostId: "b", hostName: "Beta", linked: true, reachable: true })],
      }),
      b: env({
        id: "b",
        name: "Beta",
        status: "open",
        update: readyUpdate,
        peers: [peer({ hostId: "c", hostName: "Charlie", linked: true, reachable: true, update: readyUpdate })],
      }),
    };
    const devices = selectFleetUpdates(environments, "a");

    await checkAllFleetUpdates(devices, environments, "a");

    // C is checked via B (wave 1). A and B are covered by checkAllUpdates(A) (wave 3).
    // B is NOT checked individually — that would be a duplicate.
    expect(checkUpdateSpy).toHaveBeenCalledTimes(1);
    expect(checkUpdateSpy).toHaveBeenCalledWith("b", { hostId: "c", target: "all" });
    expect(checkAllSpy).toHaveBeenCalledTimes(1);
    expect(checkAllSpy).toHaveBeenCalledWith("a", "all");
  });

  it("includes indirect peers reachable through non-primary forwarders", async () => {
    const checkUpdateSpy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    vi.spyOn(api, "checkAllUpdates").mockResolvedValue({});

    // Primary A is open but has no peers. B is direct and open, links C.
    const environments = {
      a: env({ id: "a", name: "Alpha", isLocal: true, status: "open", update: readyUpdate, peers: [] }),
      b: env({
        id: "b",
        name: "Beta",
        status: "open",
        update: readyUpdate,
        peers: [peer({ hostId: "c", hostName: "Charlie", linked: true, reachable: true, update: readyUpdate })],
      }),
    };
    const devices = selectFleetUpdates(environments, "a");

    await checkAllFleetUpdates(devices, environments, "a");

    // C via B (wave 1), B direct (wave 2), A via checkAll (wave 3).
    expect(checkUpdateSpy).toHaveBeenCalledWith("b", { hostId: "c", target: "all" });
    expect(checkUpdateSpy).toHaveBeenCalledWith("b", { target: "all" });
  });
});

describe("installAllFleetUpdates", () => {
  const readyUpdate = update({ status: "ready", availableVersion: "1.1.0" });

  it("dispatches each host exactly once, installing indirect peers before forwarders", async () => {
    const calls: string[] = [];
    vi.spyOn(api, "installUpdate").mockImplementation(async (hostId, opts) => {
      const targetHostId = typeof opts === "string" ? opts : opts?.hostId;
      calls.push(targetHostId ? `install:${hostId}->${targetHostId}` : `install:${hostId}`);
      return update({ status: "installing" });
    });
    vi.spyOn(api, "installAllUpdates").mockImplementation(async (hostId) => {
      calls.push(`installAll:${hostId}`);
      return {};
    });

    const environments = {
      a: env({
        id: "a",
        name: "Alpha",
        isLocal: true,
        status: "open",
        update: readyUpdate,
        peers: [peer({ hostId: "b", hostName: "Beta", linked: true, reachable: true })],
      }),
      b: env({
        id: "b",
        name: "Beta",
        status: "open",
        update: readyUpdate,
        peers: [peer({ hostId: "c", hostName: "Charlie", linked: true, reachable: true, update: readyUpdate })],
      }),
    };
    const devices = selectFleetUpdates(environments, "a");

    await installAllFleetUpdates(devices, environments, "a");

    // Strict order: C via B first, then installAll(A) covering B and A.
    expect(calls).toEqual(["install:b->c", "installAll:a"]);
  });

  it("installs direct non-primary hosts not linked to primary before the primary batch", async () => {
    const calls: string[] = [];
    vi.spyOn(api, "installUpdate").mockImplementation(async (hostId) => {
      calls.push(`install:${hostId}`);
      return update({ status: "installing" });
    });
    vi.spyOn(api, "installAllUpdates").mockImplementation(async (hostId) => {
      calls.push(`installAll:${hostId}`);
      return {};
    });

    const environments = {
      a: env({ id: "a", name: "Alpha", isLocal: true, status: "open", update: readyUpdate, peers: [] }),
      b: env({ id: "b", name: "Beta", status: "open", update: readyUpdate, peers: [] }),
    };
    const devices = selectFleetUpdates(environments, "a");

    await installAllFleetUpdates(devices, environments, "a");

    expect(calls).toEqual(["install:b", "installAll:a"]);
  });

  it("skips the primary batch when there is no primary host", async () => {
    const installAllSpy = vi.spyOn(api, "installAllUpdates").mockResolvedValue({});
    vi.spyOn(api, "installUpdate").mockResolvedValue(update({ status: "installing" }));

    const environments = {
      b: env({ id: "b", name: "Beta", status: "open", update: readyUpdate, peers: [] }),
    };
    const devices = selectFleetUpdates(environments, null);

    await installAllFleetUpdates(devices, environments, null);
    expect(installAllSpy).not.toHaveBeenCalled();
  });

  it("distinguishes toast outcomes for installing, deferred, and failed results", async () => {
    vi.spyOn(api, "installUpdate").mockResolvedValue(update({ status: "installing" }));
    vi.spyOn(api, "installAllUpdates").mockResolvedValue({
      a: { ok: true, state: update({ status: "installing" }) },
      b: { ok: true, state: update({ status: "waitingForIdle", waitingSessions: 2 }) },
      c: { ok: false, error: "disk full" },
    });

    const environments = {
      a: env({ id: "a", name: "Alpha", isLocal: true, status: "open", update: readyUpdate, peers: [] }),
    };
    const devices = selectFleetUpdates(environments, "a");

    const results = await installAllFleetUpdates(devices, environments, "a");

    // Results should distinguish the three outcomes.
    expect(results.a).toEqual({ ok: true, state: expect.objectContaining({ status: "installing" }) });
    expect(results.b).toEqual({ ok: true, state: expect.objectContaining({ status: "waitingForIdle" }) });
    expect(results.c).toEqual({ ok: false, error: "disk full" });
  });
});

// ---- harness (coding agent CLI) update helpers ----------------------------------------------------------------------

describe("newerStableVersion", () => {
  it("compares stable semver versions numerically", () => {
    expect(newerStableVersion("2.1.4", "2.2.0")).toBe(true);
    expect(newerStableVersion("1.9.9", "1.10.0")).toBe(true);
    expect(newerStableVersion("2.0.0", "1.99.0")).toBe(false);
    expect(newerStableVersion("1.2.3", "1.2.3")).toBe(false);
  });

  it("refuses to compare when either side is a prerelease", () => {
    expect(newerStableVersion("1.2.3-beta", "1.2.4")).toBe(false);
    expect(newerStableVersion("1.2.3", "1.2.4-beta")).toBe(false);
  });
});

describe("isHarnessReadyToInstall", () => {
  it("requires canUpdate, a latest version, and ready or retryable-error status", () => {
    expect(isHarnessReadyToInstall(harnessUpdate({ status: "ready", latest: "2.2.0" }))).toBe(true);
    expect(isHarnessReadyToInstall(harnessUpdate({ status: "ready", latest: null }))).toBe(false);
    expect(isHarnessReadyToInstall(harnessUpdate({ status: "idle", latest: "2.2.0" }))).toBe(false);
    expect(isHarnessReadyToInstall(harnessUpdate({ canUpdate: false, status: "ready", latest: "2.2.0" }))).toBe(false);
  });

  it("treats an error as retryable only when current is older than latest", () => {
    expect(
      isHarnessReadyToInstall(harnessUpdate({ status: "error", current: "2.1.4", latest: "2.2.0" })),
    ).toBe(true);
    expect(
      isHarnessReadyToInstall(harnessUpdate({ status: "error", current: "2.2.0", latest: "2.2.0" })),
    ).toBe(false);
    expect(isHarnessReadyToInstall(harnessUpdate({ status: "error", current: null, latest: "2.2.0" }))).toBe(false);
  });
});

describe("harness device guards", () => {
  const ready = harnessUpdate({ status: "ready", latest: "2.2.0" });

  it("canInstallHarness requires reachable, routed and ready-to-install", () => {
    expect(canInstallHarness(device(), ready)).toBe(true);
    expect(canInstallHarness(device({ reachable: false }), ready)).toBe(false);
    expect(canInstallHarness(device({ viaHostId: null }), ready)).toBe(false);
    expect(canInstallHarness(device(), harnessUpdate({ status: "idle" }))).toBe(false);
  });

  it("canCancelHarness requires waitingForIdle on a reachable routed device", () => {
    const waiting = harnessUpdate({ status: "waitingForIdle", waitingSessions: 1 });
    expect(canCancelHarness(device(), waiting)).toBe(true);
    expect(canCancelHarness(device({ reachable: false }), waiting)).toBe(false);
    expect(canCancelHarness(device(), ready)).toBe(false);
  });

  it("canCheckDeviceAll includes headless hosts and excludes busy ones", () => {
    // Headless host: no desktop shell, but coding agents can still be checked.
    expect(canCheckDeviceAll(device({ update: update({ canUpdate: false }) }))).toBe(true);
    expect(canCheckDeviceAll(device())).toBe(true);
    expect(canCheckDeviceAll(device({ reachable: false }))).toBe(false);
    expect(canCheckDeviceAll(device({ viaHostId: null }))).toBe(false);
    expect(canCheckDeviceAll(device({ update: update({ status: "checking" }) }))).toBe(false);
    expect(canCheckDeviceAll(device({ update: update({ status: "installing" }) }))).toBe(false);
    expect(canCheckDeviceAll(device({ update: update({ status: "waitingForIdle" }) }))).toBe(false);
    expect(
      canCheckDeviceAll(device({ harnesses: [harnessUpdate({ status: "installing" })] })),
    ).toBe(false);
    expect(
      canCheckDeviceAll(device({ harnesses: [harnessUpdate({ status: "waitingForIdle" })] })),
    ).toBe(false);
  });
});

describe("primaryHarnessAction", () => {
  it("returns exactly one mutually-exclusive action per state", () => {
    const d = device();
    expect(primaryHarnessAction(d, harnessUpdate({ status: "waitingForIdle", waitingSessions: 1 }))).toBe("cancel");
    expect(primaryHarnessAction(d, harnessUpdate({ status: "ready", latest: "2.2.0" }))).toBe("install");
    expect(primaryHarnessAction(d, harnessUpdate({ status: "ready", latest: null }))).toBeNull();
    expect(
      primaryHarnessAction(d, harnessUpdate({ status: "error", current: "2.1.4", latest: "2.2.0" })),
    ).toBe("retry");
    expect(primaryHarnessAction(d, harnessUpdate({ status: "error", current: null, latest: null }))).toBeNull();
    expect(primaryHarnessAction(d, harnessUpdate({ status: "checking" }))).toBeNull();
    expect(primaryHarnessAction(d, harnessUpdate({ status: "installing" }))).toBeNull();
    expect(primaryHarnessAction(d, harnessUpdate({ status: "idle" }))).toBeNull();
    expect(primaryHarnessAction(device({ reachable: false }), harnessUpdate({ status: "ready", latest: "2.2.0" }))).toBeNull();
    expect(primaryHarnessAction(device({ viaHostId: null }), harnessUpdate({ status: "ready", latest: "2.2.0" }))).toBeNull();
  });
});

describe("isActiveHarnessUpdate", () => {
  it("includes active states including checking, keeping up-to-date and self-updating CLIs out", () => {
    expect(isActiveHarnessUpdate(harnessUpdate({ status: "checking" }))).toBe(true);
    expect(isActiveHarnessUpdate(harnessUpdate({ status: "ready", latest: "2.2.0" }))).toBe(true);
    expect(isActiveHarnessUpdate(harnessUpdate({ status: "waitingForIdle" }))).toBe(true);
    expect(isActiveHarnessUpdate(harnessUpdate({ status: "installing" }))).toBe(true);
    expect(isActiveHarnessUpdate(harnessUpdate({ status: "error" }))).toBe(true);
    expect(isActiveHarnessUpdate(harnessUpdate({ status: "idle", checkedAt: 1 }))).toBe(false);
    expect(isActiveHarnessUpdate(harnessUpdate({ status: "idle", selfUpdates: true }))).toBe(false);
  });
});

describe("harnessStatusSummary", () => {
  it("shows Updating when an installing harness goes offline", () => {
    expect(harnessStatusSummary(harnessUpdate({ status: "installing" }), false)).toEqual({
      label: "Updating…",
      tone: "busy",
    });
  });

  it("shows Offline for any other unreachable state", () => {
    expect(harnessStatusSummary(harnessUpdate({ status: "ready", latest: "2.2.0" }), false)).toEqual({
      label: "Offline",
      tone: "muted",
    });
  });

  it("shows Checking and Updating as busy", () => {
    expect(harnessStatusSummary(harnessUpdate({ status: "checking" }), true)).toEqual({ label: "Checking…", tone: "busy" });
    expect(harnessStatusSummary(harnessUpdate({ status: "installing" }), true)).toEqual({ label: "Updating…", tone: "busy" });
  });

  it("shows the waiting session count", () => {
    expect(harnessStatusSummary(harnessUpdate({ status: "waitingForIdle", waitingSessions: 3 }), true)).toEqual({
      label: "Waiting for 3 sessions…",
      tone: "waiting",
    });
    expect(harnessStatusSummary(harnessUpdate({ status: "waitingForIdle", waitingSessions: 1 }), true)).toEqual({
      label: "Waiting for 1 session…",
      tone: "waiting",
    });
    expect(harnessStatusSummary(harnessUpdate({ status: "waitingForIdle", waitingSessions: 0 }), true)).toEqual({
      label: "Waiting for 1 session…",
      tone: "waiting",
    });
  });

  it("shows the version transition when ready", () => {
    expect(harnessStatusSummary(harnessUpdate({ status: "ready", current: "2.1.4", latest: "2.2.0" }), true)).toEqual({
      label: "2.1.4 → 2.2.0",
      tone: "ready",
    });
    expect(harnessStatusSummary(harnessUpdate({ status: "ready", current: null, latest: "2.2.0" }), true)).toEqual({
      label: "v2.2.0",
      tone: "ready",
    });
  });

  it("shows the error message", () => {
    expect(harnessStatusSummary(harnessUpdate({ status: "error", error: "disk full" }), true)).toEqual({
      label: "disk full",
      tone: "error",
    });
    expect(harnessStatusSummary(harnessUpdate({ status: "error" }), true)).toEqual({ label: "Update failed", tone: "error" });
  });

  it("shows background updates for self-updating CLIs", () => {
    expect(harnessStatusSummary(harnessUpdate({ status: "idle", selfUpdates: true }), true)).toEqual({
      label: "Updates in background",
      tone: "muted",
    });
  });

  it("shows Up to date after a check and Not checked yet before", () => {
    expect(harnessStatusSummary(harnessUpdate({ status: "idle", checkedAt: 123 }), true)).toEqual({
      label: "Up to date",
      tone: "idle",
    });
    expect(harnessStatusSummary(harnessUpdate({ status: "idle", checkedAt: null }), true)).toEqual({
      label: "Not checked yet",
      tone: "muted",
    });
    expect(
      harnessStatusSummary(
        harnessUpdate({ status: "idle", canUpdate: false, selfUpdates: false, current: "2.1.4", latest: "2.2.0", checkedAt: 123 }),
        true,
      ),
    ).toEqual({
      label: "2.2.0 available · update manually",
      tone: "muted",
    });
  });
});

describe("fleetUpdateCounts with harnesses", () => {
  it("combines app and harness ready/waiting/installing counts", () => {
    const devices = [
      // App ready + one harness ready = 2 ready.
      device({
        hostId: "a",
        update: update({ status: "ready", availableVersion: "1.1.0" }),
        harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
      }),
      // Headless host with a ready harness = 1 ready.
      device({
        hostId: "b",
        update: update({ canUpdate: false }),
        harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
      }),
      // App waiting + harness waiting = 2 waiting.
      device({
        hostId: "c",
        update: update({ status: "waitingForIdle", waitingSessions: 1 }),
        harnesses: [harnessUpdate({ status: "waitingForIdle", waitingSessions: 2 })],
      }),
      // Harness installing = 1 installing.
      device({
        hostId: "d",
        update: update({ canUpdate: false }),
        harnesses: [harnessUpdate({ status: "installing" })],
      }),
    ];
    const counts = fleetUpdateCounts(devices);
    expect(counts.readyCount).toBe(3);
    expect(counts.waitingCount).toBe(2);
    expect(counts.installingCount).toBe(1);
    expect(counts.hasActivity).toBe(true);
  });

  it("counts checkable devices using the same predicate as the dispatch plan", () => {
    const headlessIdle = device({ hostId: "a", update: update({ canUpdate: false }) });
    const headlessReady = device({
      hostId: "b",
      update: update({ canUpdate: false }),
      harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
    });
    const headlessBusy = device({
      hostId: "c",
      update: update({ canUpdate: false }),
      harnesses: [harnessUpdate({ status: "installing" })],
    });
    const updatableIdle = device({ hostId: "d", update: update({ status: "idle", checkedAt: 1 }) });
    const counts = fleetUpdateCounts([headlessIdle, headlessReady, headlessBusy, updatableIdle]);
    // canCheckDeviceAll: headlessIdle ✓, headlessReady ✓ (ready is not busy), headlessBusy ✗ (installing), updatableIdle ✓.
    expect(counts.checkableCount).toBe(3);
  });
});

describe("runHarnessUpdateAction", () => {
  it("dispatches install with the harness scoped through the device route", async () => {
    const spy = vi.spyOn(api, "installUpdate").mockResolvedValue(update({ status: "installing" }));
    const d = device({ hostId: "h1", viaHostId: "h1", direct: true });
    await runHarnessUpdateAction(d, "claude", "install");
    expect(spy).toHaveBeenCalledWith("h1", { harness: "claude" });
  });

  it("routes through a forwarder for indirect peers", async () => {
    const spy = vi.spyOn(api, "cancelUpdate").mockResolvedValue(update({ status: "idle" }));
    const d = device({ hostId: "peer-1", viaHostId: "local", direct: false });
    await runHarnessUpdateAction(d, "codex", "cancel");
    expect(spy).toHaveBeenCalledWith("local", { hostId: "peer-1", harness: "codex" });
  });

  it("returns null with a toast when there is no route", async () => {
    const spy = vi.spyOn(api, "installUpdate");
    const d = device({ viaHostId: null, reachable: false });
    const result = await runHarnessUpdateAction(d, "claude", "install");
    expect(result).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("checkDeviceAllUpdates", () => {
  it("checks both app and coding agents with target all", async () => {
    const spy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    const d = device({ hostId: "h1", viaHostId: "h1", direct: true });
    await checkDeviceAllUpdates(d);
    expect(spy).toHaveBeenCalledWith("h1", { target: "all" });
  });

  it("routes through a forwarder for indirect peers", async () => {
    const spy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    const d = device({ hostId: "peer-1", viaHostId: "local", direct: false });
    await checkDeviceAllUpdates(d);
    expect(spy).toHaveBeenCalledWith("local", { hostId: "peer-1", target: "all" });
  });
});

describe("installAllFleetUpdates with harnesses", () => {
  it("plans a wave for a headless host whose only ready update is a harness", async () => {
    const installSpy = vi.spyOn(api, "installUpdate").mockResolvedValue(
      update({
        canUpdate: false,
        status: "idle",
        harnesses: [harnessUpdate({ status: "installing", latest: "2.2.0" })],
      }),
    );
    vi.spyOn(api, "installAllUpdates").mockResolvedValue({});

    // Primary Mac has nothing ready. The headless Linux Box (direct, non-primary) has a ready Claude Code.
    const environments = {
      mac: env({
        id: "mac",
        name: "Mac",
        isLocal: true,
        status: "open",
        update: update({ status: "idle", checkedAt: 1 }),
        peers: [],
      }),
      linux: env({
        id: "linux",
        name: "Linux Box",
        status: "open",
        update: update({
          canUpdate: false,
          harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
        }),
        peers: [],
      }),
    };
    const devices = selectFleetUpdates(environments, "mac");

    await installAllFleetUpdates(devices, environments, "mac");

    expect(installSpy).toHaveBeenCalledWith("linux", { target: "all" });
  });

  it("counts both app and harness results in the returned states", async () => {
    vi.spyOn(api, "installAllUpdates").mockResolvedValue({
      a: {
        ok: true,
        state: update({
          status: "installing",
          harnesses: [
            harnessUpdate({ status: "installing", latest: "2.2.0" }),
            harnessUpdate({ harness: "codex", name: "Codex", status: "waitingForIdle", waitingSessions: 1, latest: "1.2.0" }),
          ],
        }),
      },
    });

    const environments = {
      a: env({
        id: "a",
        name: "Alpha",
        isLocal: true,
        status: "open",
        update: update({
          status: "ready",
          availableVersion: "1.1.0",
          harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
        }),
        peers: [],
      }),
    };
    const devices = selectFleetUpdates(environments, "a");

    const results = await installAllFleetUpdates(devices, environments, "a");
    expect(results.a).toEqual({ ok: true, state: expect.objectContaining({ status: "installing" }) });
    const state = results.a!.ok ? results.a.state : null;
    expect(state?.harnesses).toHaveLength(2);
  });
});

describe("B5: capability guard", () => {
  it("omits target for hosts without harness-updates-v1", async () => {
    const checkSpy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    const checkAllSpy = vi.spyOn(api, "checkAllUpdates").mockResolvedValue({});

    // An older primary host (no capability) + a newer direct non-primary host (with capability).
    const oldEnv = env({
      id: "old",
      name: "Old Host",
      isLocal: true,
      status: "open",
      update: update({ status: "idle", checkedAt: 1 }),
      peers: [],
    });
    oldEnv.welcome = {
      ...oldEnv.welcome!,
      host: { ...oldEnv.welcome!.host, capabilities: [] },
    };

    const environments = {
      old: oldEnv,
      newer: env({ id: "newer", name: "Newer Host", status: "open", update: update({ status: "idle", checkedAt: 1 }), peers: [] }),
    };
    const devices = selectFleetUpdates(environments, "old");
    expect(devices.find((d) => d.hostId === "old")!.supportsHarnessUpdates).toBe(false);
    expect(devices.find((d) => d.hostId === "newer")!.supportsHarnessUpdates).toBe(true);

    await checkAllFleetUpdates(devices, environments, "old");

    // The newer non-primary host gets a single check WITH target; the older primary goes through the batch WITHOUT.
    expect(checkSpy).toHaveBeenCalledWith("newer", { target: "all" });
    expect(checkAllSpy).toHaveBeenCalledWith("old", undefined);
  });

  it("passes target for hosts with harness-updates-v1", async () => {
    const checkSpy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    vi.spyOn(api, "checkAllUpdates").mockResolvedValue({});

    const environments = {
      new: env({ id: "new", name: "New Host", status: "open", update: update({ status: "idle", checkedAt: 1 }), peers: [] }),
    };
    const devices = selectFleetUpdates(environments, "new");
    expect(devices[0]!.supportsHarnessUpdates).toBe(true);

    await checkAllFleetUpdates(devices, environments, "new");

    // The primary goes through the batch call with target "all".
    expect(checkSpy).not.toHaveBeenCalled();
  });

  it("checkDeviceAllUpdates omits target for incapable hosts", async () => {
    const checkSpy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    const d = device({ supportsHarnessUpdates: false });
    await checkDeviceAllUpdates(d);
    expect(checkSpy).toHaveBeenCalledWith("h1", {});
  });

  it("checkDeviceAllUpdates passes target for capable hosts", async () => {
    const checkSpy = vi.spyOn(api, "checkUpdate").mockResolvedValue(update({ status: "idle", checkedAt: 1 }));
    const d = device({ supportsHarnessUpdates: true });
    await checkDeviceAllUpdates(d);
    expect(checkSpy).toHaveBeenCalledWith("h1", { target: "all" });
  });
});

describe("isActiveAppUpdate, isActiveDeviceUpdate and fleetSummaryText", () => {
  it("treats installing as active even when offline, and suppresses offline ready/error", () => {
    expect(isActiveAppUpdate(update({ status: "installing" }), false)).toBe(true);
    expect(isActiveAppUpdate(update({ status: "ready", availableVersion: "1.1.0" }), false)).toBe(false);
    expect(isActiveAppUpdate(update({ status: "error", error: "fail" }), false)).toBe(false);
    expect(isActiveAppUpdate(update({ status: "ready", availableVersion: "1.1.0", canUpdate: false }), true)).toBe(false);
    expect(isActiveAppUpdate(update({ status: "ready", availableVersion: "1.1.0" }), true)).toBe(true);
    expect(isActiveAppUpdate(update({ status: "idle", checkedAt: 1 }), true)).toBe(false);
  });

  it("filters devices by active app or active harness updates", () => {
    const idleDevice = device({
      hostId: "idle",
      update: update({ status: "idle", checkedAt: 1 }),
      harnesses: [harnessUpdate({ status: "idle", checkedAt: 1, current: "2.2.0", latest: "2.2.0" })],
    });
    const headlessReadyHarness = device({
      hostId: "linux",
      update: update({ canUpdate: false }),
      harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
    });
    const offlineReadyHarness = device({
      hostId: "offline",
      reachable: false,
      update: update({ canUpdate: false }),
      harnesses: [harnessUpdate({ status: "ready", latest: "2.2.0" })],
    });
    expect(isActiveDeviceUpdate(idleDevice)).toBe(false);
    expect(isActiveDeviceUpdate(headlessReadyHarness)).toBe(true);
    expect(isActiveDeviceUpdate(offlineReadyHarness)).toBe(false);
  });

  it("formats fleet summary text across ready, checking, checked and empty states", () => {
    const readyDev = device({ update: update({ status: "ready", availableVersion: "1.1.0" }) });
    const waitDev = device({ hostId: "b", update: update({ status: "waitingForIdle", waitingSessions: 1 }) });
    expect(fleetSummaryText(fleetUpdateCounts([readyDev, waitDev]), [readyDev, waitDev])).toBe("1 ready · 1 waiting");

    const checkingDev = device({ update: update({ status: "checking" }) });
    expect(fleetSummaryText(fleetUpdateCounts([checkingDev]), [checkingDev])).toBe("Checking for updates…");

    const checkedDev = device({ update: update({ status: "idle", checkedAt: 1 }) });
    expect(fleetSummaryText(fleetUpdateCounts([checkedDev]), [checkedDev])).toBe("All up to date");

    const uncheckedDev = device({ update: update({ status: "idle", checkedAt: null }) });
    expect(fleetSummaryText(fleetUpdateCounts([uncheckedDev]), [uncheckedDev])).toBe("Not checked yet");
    expect(fleetSummaryText(fleetUpdateCounts([checkedDev, uncheckedDev]), [checkedDev, uncheckedDev])).toBe("1 not checked");

    const offlineDev = device({ hostId: "off", reachable: false, update: update({ status: "idle", checkedAt: 1 }) });
    expect(fleetSummaryText(fleetUpdateCounts([checkedDev, offlineDev]), [checkedDev, offlineDev])).toBe("Up to date · 1 offline");
    expect(fleetSummaryText(fleetUpdateCounts([offlineDev]), [offlineDev])).toBe("Offline");

    expect(fleetSummaryText(fleetUpdateCounts([]), [])).toBe("No devices connected");
  });

  it("sets wave 3 batch target from primary capability even when only a linked peer has ready harnesses", async () => {
    const installAllSpy = vi.spyOn(api, "installAllUpdates").mockResolvedValue({});
    const peerUpdate = update({
      canUpdate: false,
      status: "idle",
      harnesses: [
        harnessUpdate({ harness: "claude", name: "Claude Code", status: "ready", current: "2.1.0", latest: "2.2.0" }),
        harnessUpdate({ harness: "codex", name: "Codex", status: "ready", current: "0.41.0", latest: "0.42.0" }),
      ],
    });
    const environments = {
      primary: env({
        id: "primary",
        name: "Primary Mac",
        isLocal: true,
        status: "open",
        update: update({ status: "idle", checkedAt: 1 }),
        peers: [
          {
            hostId: "peer-linux",
            hostName: "Linux Box",
            address: "linux.ts.net:8734",
            linked: true,
            reachable: true,
            lastReachedAt: 1,
            lastError: null,
            viaHostId: null,
            machine: null,
            clients: [],
            threads: [],
            update: peerUpdate,
          },
        ],
      }),
    };
    const devices = selectFleetUpdates(environments, "primary");
    await installAllFleetUpdates(devices, environments, "primary");
    expect(installAllSpy).toHaveBeenCalledWith("primary", "all");
  });
});
