import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useAppStore } from "./store";

const mocks = vi.hoisted(() => ({
  replicasList: vi.fn(),
  readReplicas: vi.fn(),
  writeReplicas: vi.fn(),
}));

vi.mock("./api", () => ({
  api: {
    replicasList: (known: unknown, hostId: string) => mocks.replicasList(known, hostId),
    replicasSnapshot: vi.fn(),
    replicasBlock: vi.fn(),
    replicasMissing: vi.fn(),
    replicasUpload: vi.fn(),
    replicasApply: vi.fn(),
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
  useAppStore.setState({ environments: {} });
});

describe("relay nudge", () => {
  it("runs a replica exchange within 50 ms on a fast nudge instead of waiting for the 5 s poll", async () => {
    vi.useFakeTimers();
    mocks.readReplicas.mockResolvedValue([]);
    mocks.writeReplicas.mockResolvedValue(undefined);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });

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
              capabilities: ["session-replication-v2"],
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
