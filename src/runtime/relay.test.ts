import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { acceptChange, forgetHost, pendingCloses } from "./sessionCache";
import { useAppStore } from "./store";

const mocks = vi.hoisted(() => ({
  replicasList: vi.fn(),
  readReplicas: vi.fn(),
  writeReplicas: vi.fn(),
  replicasApply: vi.fn(),
  info: vi.fn(),
}));

vi.mock("./lazyToast", () => ({ lazyToast: { info: mocks.info, error: vi.fn() } }));

vi.mock("./api", () => ({
  api: {
    replicasList: (known: unknown, hostId: string) => mocks.replicasList(known, hostId),
    replicasSnapshot: vi.fn(),
    replicasBlock: vi.fn(),
    replicasMissing: vi.fn(),
    replicasUpload: vi.fn(),
    replicasApply: (rows: unknown, changes: unknown, hostId: string) => mocks.replicasApply(rows, changes, hostId),
  },
}));

vi.mock("./replicaDb", () => ({
  readReplicas: () => mocks.readReplicas(),
  writeReplicas: (rows: unknown) => mocks.writeReplicas(rows),
  mergeReplica: (_prev: unknown, row: unknown) => row,
  pruneCheckpoints: () => Promise.resolve(),
}));

afterEach(() => {
  vi.useRealTimers();
  mocks.replicasList.mockReset();
  mocks.readReplicas.mockReset();
  mocks.writeReplicas.mockReset();
  mocks.replicasApply.mockReset();
  mocks.info.mockReset();
  useAppStore.setState({ environments: {} });
});

/** Connects one desktop that says it can do `capabilities`. */
function openDesktop(capabilities: string[]) {
  useAppStore.setState({
    environments: {
      "env-1": {
        id: "env-1",
        name: "studio",
        url: "ws://studio:8734/ws",
        address: "studio",
        isLocal: false,
        status: "open",
        welcome: {
          host: {
            environmentId: "env-1",
            hostName: "studio",
            address: null,
            protocolVersion: 2,
            version: "1.0.0",
            capabilities,
            pairingOpen: false,
            machine: null,
          },
          home: "/home/me",
          projects: [],
          threads: [],
          harnesses: [],
          usage: [],
          settings: null,
          peers: [],
          seq: 1,
        },
        projects: [],
        threads: {},
        harnesses: [],
        usage: [],
        settings: null,
        peers: [],
      },
    },
  });
}

describe("relay nudge", () => {
  it("runs a replica exchange within 50 ms on a fast nudge instead of waiting for the 5 s poll", async () => {
    vi.useFakeTimers();
    mocks.readReplicas.mockResolvedValue([]);
    mocks.writeReplicas.mockResolvedValue(undefined);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });

    openDesktop(["session-replication-v2"]);

    const { nudgeRelay, startRelay } = await import("./relay");
    const stop = startRelay();
    // Flush initial readReplicas().then(trimCache).finally() -> initial run().
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.replicasList).toHaveBeenCalledTimes(1);
    mocks.replicasList.mockClear();

    // Schedule a slow nudge (350 ms), then upgrade it with a fast nudge (50 ms).
    nudgeRelay(false);
    nudgeRelay(true);
    await vi.advanceTimersByTimeAsync(49);
    expect(mocks.replicasList).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.replicasList).toHaveBeenCalledTimes(1);
    expect(mocks.replicasList).toHaveBeenCalledWith({}, "env-1");
    stop();
  });
});

describe("relayed snoozes", () => {
  it.each([
    { capabilities: ["session-replication-v2"], sent: ["closed"] },
    { capabilities: ["session-replication-v2", "offline-snooze"], sent: ["closed", "snoozed"] },
  ])("hands a desktop that can do $capabilities only what it can read", async ({ capabilities, sent }) => {
    mocks.readReplicas.mockResolvedValue([]);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });
    mocks.replicasApply.mockResolvedValue({ stale: [], unlinked: [] });
    openDesktop(capabilities);
    const edit = { hostId: "env-1", guard: 1, order: 1, lastActivity: 1 };
    acceptChange({ ...edit, id: "closed", op: "a", closedAt: 5, snoozedUntil: null });
    acceptChange({ ...edit, id: "snoozed", op: "b", closedAt: null, snoozedUntil: 9 });

    const { startRelay } = await import("./relay");
    const stop = startRelay();
    window.dispatchEvent(new Event("m4code:close"));
    await vi.waitFor(() => expect(mocks.replicasApply).toHaveBeenCalled());
    expect((mocks.replicasApply.mock.calls[0]![1] as { id: string }[]).map((change) => change.id)).toEqual(sent);
    stop();
    forgetHost("env-1");
  });

  it.each([
    { wanted: "still to come", until: Date.now() + 60_000, told: 1 },
    { wanted: "already over", until: 1, told: 0 },
  ])("says a snooze $wanted was skipped only when that changes something", async ({ until, told }) => {
    const summary = { id: "s", lastActivity: 1, closedAt: null, snoozedUntil: null };
    // The session changed on its desktop after the choice was made.
    mocks.readReplicas.mockResolvedValue([{ hostId: "env-1", id: "s", guard: 2, version: 2, contentVersion: 0, floor: 0, summary }]);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });
    openDesktop(["session-replication-v2", "offline-snooze"]);
    acceptChange({ hostId: "env-1", id: "s", guard: 1, order: 1, op: "a", lastActivity: 1, closedAt: null, snoozedUntil: until });

    const { startRelay } = await import("./relay");
    const stop = startRelay();
    await vi.waitFor(() => expect(pendingCloses("env-1")).toEqual([]));
    expect(mocks.info).toHaveBeenCalledTimes(told);
    stop();
    forgetHost("env-1");
  });
});
