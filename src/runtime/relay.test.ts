import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Replica } from "@/protocol/Replica";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { useHosts } from "./hosts";
import { useSelection } from "./selection";
import { acceptChange, closeChanges, forgetHost, pendingCloses, replicaFor, replicaKey, replicas } from "./sessionCache";
import { useSessionChanges } from "./sessionChanges";
import { useAppStore } from "./store";

const mocks = vi.hoisted(() => ({
  replicasList: vi.fn(),
  readReplicas: vi.fn(),
  writeReplicas: vi.fn(),
  readEvictions: vi.fn(),
  writeEviction: vi.fn(),
  deleteEviction: vi.fn(),
  clearEvictions: vi.fn(),
  replicasApply: vi.fn(),
  replicasContinue: vi.fn(),
  replicasSnapshot: vi.fn(),
  triageThread: vi.fn(),
  info: vi.fn(),
}));

vi.mock("./lazyToast", () => ({ lazyToast: { info: mocks.info, error: vi.fn() } }));

vi.mock("./api", () => ({
  api: {
    replicasList: (known: unknown, hostId: string) => mocks.replicasList(known, hostId),
    replicasSnapshot: (id: string, version: number, hostId: string) => mocks.replicasSnapshot(id, version, hostId),
    replicasBlock: vi.fn(),
    replicasMissing: vi.fn(async () => []),
    replicasUpload: vi.fn(),
    replicasApply: (rows: unknown, changes: unknown, hostId: string) => mocks.replicasApply(rows, changes, hostId),
    replicasContinue: (params: unknown, hostId: string) => mocks.replicasContinue(params, hostId),
    triageThread: (id: string, action: string) => Promise.resolve(mocks.triageThread(id, action)),
  },
}));

vi.mock("./replicaDb", () => ({
  readReplicas: () => mocks.readReplicas(),
  writeReplicas: (rows: unknown) => mocks.writeReplicas(rows),
  readEvictions: () => Promise.resolve(mocks.readEvictions() ?? []),
  writeEviction: (row: unknown) => Promise.resolve(mocks.writeEviction(row)),
  deleteEviction: (key: string) => Promise.resolve(mocks.deleteEviction(key)),
  clearEvictions: (kind?: string) => Promise.resolve(mocks.clearEvictions(kind)),
  mergeReplica: (_prev: unknown, row: unknown) => row,
  pruneCheckpoints: () => Promise.resolve(),
}));

afterEach(() => {
  vi.useRealTimers();
  mocks.replicasList.mockReset();
  mocks.readReplicas.mockReset();
  mocks.writeReplicas.mockReset();
  mocks.readEvictions.mockReset();
  mocks.writeEviction.mockReset();
  mocks.deleteEviction.mockReset();
  mocks.clearEvictions.mockReset();
  mocks.replicasApply.mockReset();
  mocks.replicasSnapshot.mockReset();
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

  it("does not let a slow nudge skipped during a long exchange bypass the 5s throttle", async () => {
    vi.useFakeTimers();
    mocks.readReplicas.mockResolvedValue([]);
    mocks.writeReplicas.mockResolvedValue(undefined);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });
    let releaseFirst!: (value: { heads: Record<string, unknown>; rows: unknown[]; changes: unknown[] }) => void;
    mocks.replicasList.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseFirst = resolve;
      }),
    );

    openDesktop(["session-replication-v2"]);

    const { nudgeRelay, startRelay } = await import("./relay");
    const stop = startRelay();
    // Flush the initial load so the first exchange starts and hangs in replicasList.
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.replicasList).toHaveBeenCalledTimes(1);

    // A slow nudge arrives while that exchange is in flight.
    nudgeRelay(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.replicasList).toHaveBeenCalledTimes(1);

    // The long exchange settles well past the throttle window since it started.
    releaseFirst({ heads: {}, rows: [], changes: [] });
    await vi.advanceTimersByTimeAsync(0);

    // Not back-to-back (and not at the 50 ms fast cadence): the slow follow-up waits out a
    // fresh throttle window measured from the settle.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(mocks.replicasList).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.replicasList).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe("persisted evictions", () => {
  const evictedSummary = {
    id: "t-evicted",
    title: "Evicted",
    projectId: null,
    parentId: null,
    status: "idle",
    lastActivity: 1,
    closedAt: null,
    snoozedUntil: null,
  } as unknown as ThreadSummary;
  const evictedRow: Replica = {
    hostId: "env-1",
    hostName: "studio",
    id: "t-evicted",
    version: 2,
    guard: 1,
    contentVersion: 5,
    floor: 1,
    summary: evictedSummary,
    projectName: null,
    checkpoint: undefined,
  };
  const evictionKey = replicaKey("env-1", "t-evicted");

  afterEach(() => {
    replicas.clear();
    localStorage.clear();
    useSelection.setState({ threadId: null });
    forgetHost("env-1");
  });

  it("hydrates persisted evictions on startup so a cold start does not re-download them", async () => {
    mocks.readReplicas.mockResolvedValue([evictedRow]);
    mocks.readEvictions.mockResolvedValue([
      { key: evictionKey, hostId: "env-1", contentVersion: 5, kind: "evicted", at: 1 },
    ]);
    // The host advertises a checkpoint at the same contentVersion the eviction was recorded at.
    mocks.replicasList.mockResolvedValue({
      heads: { "env-1": { "t-evicted": [2, 5] } },
      rows: [],
      changes: [],
    });
    mocks.writeReplicas.mockResolvedValue(undefined);
    openDesktop(["session-replication-v2"]);

    const { startRelay } = await import("./relay");
    const stop = startRelay();
    await vi.waitFor(() => expect(mocks.replicasList).toHaveBeenCalled());
    // Let the sync loop finish its download candidates.
    await new Promise((done) => setTimeout(done, 20));
    // The evicted row is skipped: no snapshot capture is attempted for it.
    expect(mocks.replicasSnapshot).not.toHaveBeenCalled();
    stop();
  });

  it("clears a persisted eviction when the user opens the thread", async () => {
    mocks.readReplicas.mockResolvedValue([evictedRow]);
    mocks.readEvictions.mockResolvedValue([
      { key: evictionKey, hostId: "env-1", contentVersion: 5, kind: "evicted", at: 1 },
    ]);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });
    mocks.writeReplicas.mockResolvedValue(undefined);
    openDesktop(["session-replication-v2"]);
    useAppStore.setState({ threadHosts: { "t-evicted": "env-1" } });

    const { startRelay } = await import("./relay");
    const stop = startRelay();
    await vi.waitFor(() => expect(mocks.readEvictions).toHaveBeenCalled());

    // The user opens the thread: the selection subscription clears the eviction.
    useSelection.getState().select("t-evicted");
    await vi.waitFor(() => expect(mocks.deleteEviction).toHaveBeenCalledWith(evictionKey));
    stop();
  });

  it("clears persisted evictions when the cache budget increases", async () => {
    mocks.readReplicas.mockResolvedValue([]);
    mocks.readEvictions.mockResolvedValue([
      { key: evictionKey, hostId: "env-1", contentVersion: 5, kind: "evicted", at: 1 },
    ]);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });
    openDesktop(["session-replication-v2"]);

    const { setCacheBudget, startRelay } = await import("./relay");
    const stop = startRelay();
    await vi.waitFor(() => expect(mocks.readEvictions).toHaveBeenCalled());

    setCacheBudget(128);
    await vi.waitFor(() => expect(mocks.clearEvictions).toHaveBeenCalledWith("evicted"));
    expect(mocks.clearEvictions).toHaveBeenCalledWith("failedCapture");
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

describe("controlled desktops", () => {
  const summary = {
    id: "t-other",
    title: "Other",
    projectId: null,
    parentId: null,
    status: "idle",
    lastActivity: 1,
    closedAt: null,
    snoozedUntil: null,
  } as unknown as ThreadSummary;
  const foreign: Replica = {
    hostId: "env-other",
    hostName: "Other",
    id: "t-other",
    version: 3,
    guard: 1,
    contentVersion: 2,
    floor: 1,
    summary,
    projectName: null,
    checkpoint: { version: 2, savedAt: 1, branch: null, head: null, dirty: null, blocks: ["h"], chunks: ["[]"] },
  };

  afterEach(() => {
    replicas.clear();
    localStorage.clear();
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
  });

  it("never sends or accepts another owner's sessions, checkpoints or changes", async () => {
    mocks.readReplicas.mockResolvedValue([]);
    mocks.replicasList.mockResolvedValue({
      heads: { "env-other": { "t-other": [9, 5] } },
      rows: [{ ...foreign, id: "t-incoming", hostId: "env-other" }],
      changes: [{ hostId: "env-other", id: "t-other", guard: 1, order: 1, op: "from-ctrl", closedAt: 5, snoozedUntil: null, lastActivity: 1 }],
    });
    mocks.writeReplicas.mockResolvedValue(undefined);
    const applied: { rows: unknown; changes: unknown; host: string }[] = [];
    mocks.replicasApply.mockImplementation(async (rows: unknown, changes: unknown, host: string) => {
      applied.push({ rows, changes, host });
      return { stale: [], unlinked: [] };
    });
    openDesktop(["session-replication-v2"]);
    const base = useAppStore.getState().environments["env-1"]!;
    useAppStore.setState({
      environments: {
        "env-1": {
          ...base,
          access: "controlled",
          peers: [{ hostId: "env-other", linked: true, threads: [] } as unknown as (typeof base)["peers"][number]],
        },
      },
    });
    replicas.set(replicaKey("env-other", "t-other"), foreign);
    acceptChange({ hostId: "env-other", id: "t-other", guard: 1, order: 1, op: "local", lastActivity: 1, closedAt: 5, snoozedUntil: null });
    const foreignBefore = closeChanges("env-other").map((change) => change.op);
    acceptChange({ hostId: "env-1", id: "t-own", guard: 1, order: 2, op: "own", lastActivity: 1, closedAt: 5, snoozedUntil: null });

    const { startRelay } = await import("./relay");
    const stop = startRelay();
    try {
      await vi.waitFor(() => expect(applied.some((call) => call.host === "env-1")).toBe(true));
      expect(mocks.replicasList).toHaveBeenCalledWith({}, "env-1");
      for (const call of applied.filter((one) => one.host === "env-1")) {
        for (const row of call.rows as Replica[]) expect(row.hostId).toBe("env-1");
        for (const change of call.changes as { hostId: string }[]) expect(change.hostId).toBe("env-1");
      }
      expect(replicaFor("env-other", "t-incoming")).toBeUndefined();
      expect(closeChanges("env-other").map((change) => change.op)).toEqual(foreignBefore);
    } finally {
      stop();
      forgetHost("env-1");
    }
  });

  it("lying X with A linked in its list gets nothing of A in the first second", async () => {
    mocks.readReplicas.mockResolvedValue([]);
    mocks.replicasList.mockResolvedValue({
      heads: { a: { "t-a": [9, 5] } },
      rows: [{ ...foreign, hostId: "a", hostName: "A", id: "t-from-x-inventory" }],
      changes: [{ hostId: "a", id: "t-a", guard: 1, order: 1, op: "from-x", closedAt: 5, snoozedUntil: null, lastActivity: 1 }],
    });
    mocks.writeReplicas.mockResolvedValue(undefined);
    const applied: { rows: unknown; changes: unknown; host: string }[] = [];
    mocks.replicasApply.mockImplementation(async (rows: unknown, changes: unknown, host: string) => {
      applied.push({ rows, changes, host });
      return { stale: [], unlinked: [] };
    });
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
    openDesktop(["session-replication-v2"]);
    const base = useAppStore.getState().environments["env-1"]!;
    useAppStore.setState({
      environments: {
        x: {
          ...base,
          id: "x",
          name: "X",
          claims: { a: { access: "controlled", since: Date.now() } },
          peers: [{ hostId: "a", linked: true, threads: [] } as unknown as (typeof base)["peers"][number]],
        },
      },
      primaryHostId: "x",
    });
    const rowA: Replica = { ...foreign, hostId: "a", hostName: "A", id: "t-a", summary: { ...summary, id: "t-a" } };
    replicas.set(replicaKey("a", "t-a"), rowA);
    acceptChange({ hostId: "a", id: "t-a", guard: 1, order: 2, op: "own-a", lastActivity: 1, closedAt: 5, snoozedUntil: null });

    const { startRelay } = await import("./relay");
    const stop = startRelay();
    try {
      await vi.waitFor(() => expect(mocks.replicasList).toHaveBeenCalledWith({}, "x"));
      await new Promise((done) => setTimeout(done, 20));
      for (const call of applied) {
        for (const row of call.rows as Replica[]) expect(row.hostId).toBe("x");
        for (const change of call.changes as { hostId: string }[]) expect(change.hostId).toBe("x");
      }
      expect(replicaFor("a", "t-from-x-inventory")).toBeUndefined();
    } finally {
      stop();
      forgetHost("x");
    }
  });

  it("O offline after a reload still vouches for its real peer, so a phone carries sessions between two linked computers", async () => {
    mocks.readReplicas.mockResolvedValue([]);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });
    mocks.writeReplicas.mockResolvedValue(undefined);
    const applied: { rows: unknown; changes: unknown; host: string }[] = [];
    mocks.replicasApply.mockImplementation(async (rows: unknown, changes: unknown, host: string) => {
      applied.push({ rows, changes, host });
      return { stale: [], unlinked: [] };
    });
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: { owner: ["carrier"] }, controlled: [] });
    openDesktop(["session-replication-v2"]);
    const base = useAppStore.getState().environments["env-1"]!;
    useAppStore.setState({
      environments: { carrier: { ...base, id: "carrier", name: "Carrier" } },
      primaryHostId: "carrier",
    });
    const rowOwner: Replica = { ...foreign, hostId: "owner", hostName: "Owner", id: "t-owner", summary: { ...summary, id: "t-owner" } };
    replicas.set(replicaKey("owner", "t-owner"), rowOwner);
    acceptChange({ hostId: "owner", id: "t-owner", guard: 1, order: 2, op: "own-owner", lastActivity: 1, closedAt: 5, snoozedUntil: null });

    const { startRelay } = await import("./relay");
    const stop = startRelay();
    try {
      await vi.waitFor(() => expect(applied.some((call) => call.host === "carrier")).toBe(true));
      const sent = applied.find((call) => call.host === "carrier")!;
      expect((sent.rows as Replica[]).some((row) => row.hostId === "owner")).toBe(true);
      expect((sent.changes as { hostId: string }[]).some((change) => change.hostId === "owner")).toBe(true);
    } finally {
      stop();
      forgetHost("owner");
    }
  });
});

describe("a dispute the user has not settled", () => {
  it("carries nothing through either side, whoever vouched for it before", async () => {
    mocks.readReplicas.mockResolvedValue([]);
    mocks.replicasList.mockResolvedValue({ heads: {}, rows: [], changes: [] });
    mocks.writeReplicas.mockResolvedValue(undefined);
    const applied: { rows: Replica[]; host: string }[] = [];
    mocks.replicasApply.mockImplementation(async (rows: Replica[], _changes: unknown, host: string) => {
      applied.push({ rows, host });
      return { stale: [], unlinked: [] };
    });
    // B vouched for X before it heard that X was lowered; X vouches for whomever it likes.
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: { b: ["x"], x: ["a", "b"] }, controlled: [] });
    openDesktop(["session-replication-v2"]);
    const base = useAppStore.getState().environments["env-1"]!;
    useAppStore.setState({
      environments: {
        a: { ...base, id: "a", name: "A", claims: { x: { access: "controlled", since: Date.now() } } },
        x: { ...base, id: "x", name: "X", claims: {} },
        b: { ...base, id: "b", name: "B", claims: {} },
      },
      primaryHostId: "a",
    });
    for (const [hostId, id] of [["b", "t-b"], ["x", "t-x"]] as const)
      replicas.set(replicaKey(hostId, id), {
        hostId, hostName: hostId, id, version: 1, guard: 1, contentVersion: 1, floor: 1, projectName: null,
        summary: { id, title: id, parentId: null, status: "idle", lastActivity: 1, closedAt: null } as unknown as ThreadSummary,
        continuedFrom: { hostId: "a", id: "victim", version: 1 },
      });
    const { startRelay } = await import("./relay");
    const stop = startRelay();
    try {
      await vi.waitFor(() => expect(mocks.replicasList).toHaveBeenCalledWith(expect.anything(), "x"));
      await vi.waitFor(() => expect(mocks.replicasList).toHaveBeenCalledWith(expect.anything(), "b"));
      await new Promise((done) => setTimeout(done, 20));
      expect(applied.flatMap(({ rows, host }) => rows.filter((row) => row.hostId !== host).map((row) => [row.hostId, host]))).toEqual([]);
    } finally {
      stop();
      for (const id of ["a", "b", "x"]) forgetHost(id);
    }
  });
});

describe("continuing on another device", () => {
  const OLD = { id: "old", title: "Session", projectId: null, parentId: null, status: "idle", lastActivity: 1, closedAt: null, snoozedUntil: null } as unknown as ThreadSummary;
  const NEW = { ...OLD, id: "new" };
  const source: Replica = {
    hostId: "source", hostName: "source", id: "old", version: 3, guard: 1, contentVersion: 2, floor: 1, summary: OLD, projectName: null,
    checkpoint: { version: 2, savedAt: 1, branch: null, head: null, dirty: null, blocks: ["h"], chunks: ["[]"] },
  };
  const news = { ...source, hostId: "env-1", id: "new", summary: NEW, continuedFrom: { hostId: "source", id: "old", version: 2 } };

  async function move(status: "open" | "offline", moved?: string[], row: Replica = news) {
    openDesktop(["session-replication-v2"]);
    const target = useAppStore.getState().environments["env-1"]!;
    const peer = (hostId: string) => [{ hostId, linked: true, threads: [] }] as unknown as typeof target.peers;
    useAppStore.setState({
      environments: {
        "env-1": { ...target, peers: peer("source") },
        source: { ...target, id: "source", status, peers: peer("env-1"), threads: { old: OLD } },
      },
      threads: { old: OLD },
      threadHosts: { old: "source" },
    });
    replicas.set(replicaKey("source", "old"), source);
    mocks.replicasList.mockImplementation(async (_known: unknown, via: string) => ({ heads: {}, rows: via === "env-1" ? [row] : [], changes: [] }));
    mocks.replicasApply.mockImplementation(async (_rows: unknown, _changes: unknown, to: string) => ({ stale: [], unlinked: [], ...(to === "source" && moved ? { moved } : {}) }));
    mocks.replicasContinue.mockResolvedValue({ thread: NEW });
    mocks.triageThread.mockResolvedValue(null);
    const { continueOnDevice } = await import("./relay");
    await continueOnDevice("old", "env-1");
    expect(useSelection.getState().threadId).toBe("new");
    // Out of the list from the moment the other one is in it.
    expect(useSessionChanges.getState().changing).toEqual({ old: ["moved"] });
    await vi.waitFor(() => expect(useSessionChanges.getState().changing).toEqual({}));
  }

  afterEach(() => {
    replicas.clear();
    localStorage.clear();
    mocks.triageThread.mockReset();
    useSelection.setState({ threadId: null });
  });

  it("has the desktop it came from delete its copy, and closes nothing", async () => {
    await move("open", ["old"]);
    expect(mocks.replicasApply).toHaveBeenLastCalledWith([{ ...news, checkpoint: undefined }], [], "source");
    expect(mocks.triageThread).not.toHaveBeenCalledWith("old", expect.anything());
  });

  it("never passes on a row that names another session than the one moved", async () => {
    await move("open", ["old"], { ...news, continuedFrom: { hostId: "source", id: "another", version: 2 } });
    expect(mocks.replicasApply.mock.calls.filter(([, , to]) => to === "source").flatMap(([rows]) => rows as Replica[]).filter((row) => row.id === "new")).toEqual([]);
    expect(mocks.triageThread).toHaveBeenCalledWith("old", "close");
  });

  it("closes a copy that desktop kept, or one it is too old to delete", async () => {
    await move("open");
    expect(mocks.triageThread).toHaveBeenCalledWith("old", "close");
  });

  it("closes the copy of a desktop that is away until it hears of the move", async () => {
    await move("offline");
    expect(mocks.triageThread).not.toHaveBeenCalledWith("old", expect.anything());
    expect(pendingCloses("source")).toMatchObject([{ id: "old", closedAt: expect.any(Number) }]);
  });
});
