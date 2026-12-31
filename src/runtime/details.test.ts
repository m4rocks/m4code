import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { Replica } from "@/protocol/Replica";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadState } from "@/protocol/ThreadState";

import {
  WARM_LIMIT,
  activateThread,
  clearCachedThreads,
  loadThread,
  parkThread,
  primeCheckpointDetail,
  releaseThread,
  routeEvent,
  routeEvents,
  useLoadFailures,
} from "./details";
import { replicas, replicaKey } from "./sessionCache";
import { useAppStore, type EnvironmentState } from "./store";

const mocks = vi.hoisted(() => ({
  getThread: vi.fn(),
  unsubscribeThread: vi.fn(),
  meshSubscribe: vi.fn(),
  meshUnsubscribe: vi.fn(),
  hasProxiedTerminals: vi.fn(),
  liveSubscription: vi.fn(),
}));

vi.mock("@/runtime/api", () => ({
  api: {
    getThread: (id: string, ifContent?: number | null) => mocks.getThread(id, ifContent),
    unsubscribeThread: (id: string) => mocks.unsubscribeThread(id),
  },
  meshSubscribe: (...args: unknown[]) => mocks.meshSubscribe(...args),
  meshUnsubscribe: (...args: unknown[]) => mocks.meshUnsubscribe(...args),
  hasProxiedTerminals: (...args: unknown[]) => mocks.hasProxiedTerminals(...args),
  liveSubscription: (...args: unknown[]) => mocks.liveSubscription(...args),
}));

const user: Entry = { User: "hello" };
const agent: Entry = { Agent: "hi" };

function state(): ThreadState {
  return {
    plan: [],
    commands: [],
    config: [],
    modes: [],
    mode: null,
    cacheUsage: {
      turns: 0,
      input_tokens: 0,
      cached_read_tokens: 0,
      cached_write_tokens: 0,
      output_tokens: 0,
      last_input_tokens: 0,
      last_cached_read_tokens: 0,
      last_cached_write_tokens: 0,
    },
    pending: [],
    queued: [],
    turnStartedAt: null,
    checkpoints: [],
    turns: [],
    configErrors: [],
    attachedGithub: [],
    linkedSessions: [],
  };
}

function detail(entries: Entry[]): ThreadDetail {
  return {
    summary: {
      id: "t1",
      projectId: null,
      cwd: "/work/app",
      title: "Thread one",
      harness: "claude",
      model: null,
      effort: null,
      permission: null,
      status: "idle",
      statusReason: null,
      createdAt: 1,
      lastActivity: 2,
      lastVisitedAt: null,
      snoozedUntil: null,
      pinnedAt: null,
      closedAt: null,
      position: null,
      parentId: null,
      side: false,
      worktree: null,
      tokens: 0,
      costUsd: null,
      context: null,
      native: false,
    },
    entries,
    state: state(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  clearCachedThreads();
  mocks.getThread.mockReset();
  mocks.unsubscribeThread.mockReset().mockResolvedValue(null);
  mocks.meshSubscribe.mockReset().mockResolvedValue({ subscriptionId: "sub-1", bootId: "b", seq: 1, liveId: "live-1" });
  mocks.meshUnsubscribe.mockReset();
  mocks.hasProxiedTerminals.mockReset().mockReturnValue(false);
  mocks.liveSubscription.mockReset().mockReturnValue({ subscriptionId: "sub-1", liveId: "live-1" });
  replicas.delete(replicaKey("source", "t1"));
  useAppStore.setState({
    status: "open",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    details: {},
    openThreads: [],
    threadHosts: {},
    environments: {},
  });
});

/** The store as boot leaves it when host A is open and lists host B as a live, linked, single-hop peer. */
function relayReachesBeta(): void {
  const alpha = {
    id: "env-a",
    name: "Alpha",
    url: "",
    address: null,
    isLocal: true,
    status: "open",
    welcome: { host: { capabilities: ["peer-proxy-v1", "peer-live-v1"] } },
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [
      {
        hostId: "env-b",
        hostName: "Beta",
        address: "",
        linked: true,
        reachable: true,
        lastReachedAt: null,
        lastError: null,
        viaHostId: null,
        machine: null,
        clients: [],
        threads: [],
        live: true,
        liveCapabilities: ["peer-proxy-v1", "peer-live-v1"],
      },
    ],
  } as unknown as EnvironmentState;
  useAppStore.setState({ environments: { "env-a": alpha }, threadHosts: { t1: "env-b" } });
}

describe("thread details", () => {
  it("fetches once and subscribes with that one threads.get", async () => {
    mocks.getThread.mockResolvedValue(detail([user]));

    await loadThread("t1");
    await loadThread("t1");
    expect(mocks.getThread).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().details.t1?.entries).toEqual([user]);
    expect(useAppStore.getState().openThreads).toEqual(["t1"]);
  });

  it("takes in nothing for a conversation that was left", async () => {
    mocks.getThread.mockResolvedValue(detail([user]));
    await loadThread("t1");
    releaseThread("t1");
    routeEvent({ type: "state", threadId: "t1", state: state() }, "env-1");
    routeEvent({ type: "entry", threadId: "t1", index: 5, entry: agent }, "env-1");
    expect(useAppStore.getState().details.t1).toBeUndefined();
    expect(useAppStore.getState().openThreads).toEqual([]);
    expect(mocks.getThread).toHaveBeenCalledTimes(1);
  });

  it("fetches again when an event that arrived meanwhile skipped past the answer", async () => {
    const first = deferred<ThreadDetail>();
    mocks.getThread.mockReturnValueOnce(first.promise).mockResolvedValueOnce(detail([user, agent, user]));
    const loading = loadThread("t1");
    routeEvent({ type: "entry", threadId: "t1", index: 2, entry: user }, "env-1");
    first.resolve(detail([user]));
    await loading;
    await vi.waitFor(() => expect(useAppStore.getState().details.t1?.entries).toHaveLength(3));
    expect(mocks.getThread).toHaveBeenCalledTimes(2);
  });

  it("says why a conversation could not be loaded until it is tried again", async () => {
    mocks.getThread.mockRejectedValueOnce(new Error("too far away")).mockResolvedValueOnce(detail([user]));
    await loadThread("t1");
    expect(useLoadFailures.getState().t1).toBe("too far away");
    await loadThread("t1");
    expect(useLoadFailures.getState().t1).toBeUndefined();
    expect(useAppStore.getState().details.t1?.entries).toEqual([user]);
  });

  it("re-fetches when asked to refresh, for a reconnect that lost the subscription", async () => {
    mocks.getThread.mockResolvedValue(detail([user]));
    await loadThread("t1");

    await loadThread("t1", { refresh: true });
    expect(mocks.getThread).toHaveBeenCalledTimes(2);
  });

  it("replays events that arrived while the fetch was in flight", async () => {
    const answer = deferred<ThreadDetail>();
    mocks.getThread.mockReturnValue(answer.promise);

    const loading = loadThread("t1");
    routeEvent({ type: "entry", threadId: "t1", index: 1, entry: agent }, "env-1");
    routeEvent({ type: "entry", threadId: "t1", index: 0, entry: user }, "env-1");
    answer.resolve(detail([user]));
    await loading;

    expect(useAppStore.getState().details.t1?.entries).toEqual([user, agent]);
  });

  it("drops the buffer at the cap instead of replaying events held back after it", async () => {
    const first = deferred<ThreadDetail>();
    const second = deferred<ThreadDetail>();
    mocks.getThread.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const loading = loadThread("t1");
    for (let index = 0; index < 1_000; index++) {
      routeEvent({ type: "entry", threadId: "t1", index: 1, entry: agent }, "env-1");
    }
    // Past the cap: held back, not buffered for a partial replay over the answer.
    routeEvent({ type: "entry", threadId: "t1", index: 1, entry: { Agent: "bogus" } }, "env-1");

    first.resolve(detail([user]));
    await loading;

    // The dropped buffer reported a miss and re-fetched whole; nothing partial was replayed.
    expect(mocks.getThread).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().details.t1?.entries).toEqual([user]);

    second.resolve(detail([user, agent]));
    await vi.waitFor(() => expect(useAppStore.getState().details.t1?.entries).toEqual([user, agent]));
  });

  it("re-fetches a thread whose entry index names something we never received", async () => {
    mocks.getThread.mockResolvedValue(detail([user]));
    await loadThread("t1");

    routeEvent({ type: "entry", threadId: "t1", index: 5, entry: agent }, "env-1");
    expect(mocks.getThread).toHaveBeenCalledTimes(2);
    // The gap is not patched locally: the conversation comes back from the host whole.
    expect(useAppStore.getState().details.t1?.entries).toEqual([user]);
  });

  it("keeps asking for a conversation the host cannot catch up on, only slower", async () => {
    vi.useFakeTimers();
    try {
      // Each fetch misses one more event while it is on its way.
      mocks.getThread.mockImplementation(async () => {
        routeEvent({ type: "entry", threadId: "t1", index: 5, entry: agent }, "env-1");
        return detail([user]);
      });
      await loadThread("t1");
      await vi.advanceTimersByTimeAsync(0);
      const quick = mocks.getThread.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_900);
      expect(mocks.getThread).toHaveBeenCalledTimes(quick);
      expect(quick).toBe(4);
      mocks.getThread.mockResolvedValue(detail([user, agent]));
      await vi.advanceTimersByTimeAsync(200);
      expect(useAppStore.getState().details.t1?.entries).toEqual([user, agent]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases one conversation before another takes its place", async () => {
    mocks.getThread.mockResolvedValue(detail([user]));
    await loadThread("t1");

    releaseThread("t1");
    expect(mocks.unsubscribeThread).toHaveBeenCalledWith("t1");
    expect(useAppStore.getState().openThreads).toEqual([]);
    expect(useAppStore.getState().details.t1).toBeUndefined();
  });

  it("keeps a released thread released when its fetch answers late", async () => {
    const answer = deferred<ThreadDetail>();
    mocks.getThread.mockReturnValue(answer.promise);

    const loading = loadThread("t1");
    releaseThread("t1");
    answer.resolve(detail([user]));
    await loading;

    expect(useAppStore.getState().details.t1).toBeUndefined();
    expect(useAppStore.getState().openThreads).toEqual([]);
  });

  it("ignores the answer of the fetch a newer one replaced", async () => {
    const replaced = deferred<ThreadDetail>();
    const current = deferred<ThreadDetail>();
    mocks.getThread.mockReturnValueOnce(replaced.promise).mockReturnValueOnce(current.promise);

    const first = loadThread("t1");
    releaseThread("t1");
    const second = loadThread("t1");

    current.resolve(detail([user]));
    await second;
    // The stale snapshot predates the release: landing it would drop what the newer fetch brought.
    replaced.resolve(detail([]));
    await first;

    expect(useAppStore.getState().details.t1?.entries).toEqual([user]);
  });

  it("seeds cached details immediately when returning to a recent thread while refreshing", async () => {
    mocks.getThread.mockResolvedValueOnce(detail([user]));
    await loadThread("t1");
    releaseThread("t1");
    expect(useAppStore.getState().details.t1).toBeUndefined();

    const refresh = deferred<ThreadDetail>();
    mocks.getThread.mockReturnValueOnce(refresh.promise);
    const loading = loadThread("t1");
    // Cached entries appear synchronously before the host replies.
    expect(useAppStore.getState().details.t1?.entries).toEqual([user]);

    refresh.resolve(detail([user, agent]));
    await loading;
    expect(useAppStore.getState().details.t1?.entries).toEqual([user, agent]);
  });

  it("keeps the final idle row if a stale details response arrives later", async () => {
    const get = deferred<ThreadDetail>();
    mocks.getThread.mockReturnValue(get.promise);

    const loading = loadThread("t1", { refresh: true });
    routeEvent({ type: "thread", seq: 10, thread: detail([user, agent]).summary }, "env-1");
    expect(useAppStore.getState().threads.t1?.status).toEqual("idle");

    const stale = detail([user, agent]);
    stale.summary.status = "working";
    get.resolve(stale);
    await loading;
    // The answer predates the event: its older summary must not overwrite the newer status.
    expect(useAppStore.getState().threads.t1?.status).toEqual("idle");
  });

  it("replaces a previously viewed session with the shorter rewound offline version", async () => {
    mocks.getThread.mockResolvedValue(detail([user, agent]));
    await loadThread("t1");
    releaseThread("t1");

    useAppStore.setState({ threadHosts: { t1: "source" } });
    const rewound: Replica = {
      hostId: "source",
      hostName: "Source",
      id: "t1",
      version: 13,
      guard: 0,
      contentVersion: 12,
      floor: 12,
      summary: detail([user]).summary,
      projectName: null,
      checkpoint: {
        version: 12,
        savedAt: 3,
        branch: null,
        head: null,
        dirty: null,
        blocks: ["block"],
        chunks: [JSON.stringify([[user, null, null]])],
      },
    };
    replicas.set(replicaKey("source", "t1"), rewound);

    await loadThread("t1");
    // The checkpoint is the rewound conversation: the cached snapshot still holds the deleted entry.
    expect(useAppStore.getState().details.t1?.entries).toEqual([user]);
  });

  it("joins streamed text to the message, over the answer of a fetch too, and fetches again when some was lost", async () => {
    const append = (at: number, text: string) => routeEvent({ type: "append", threadId: "t1", index: 1, at, text }, "env-1");
    const get = deferred<ThreadDetail>();
    mocks.getThread.mockReturnValueOnce(get.promise);
    const loading = loadThread("t1");
    append(2, " there");
    get.resolve(detail([user, agent]));
    await loading;
    append(8, "!");
    expect(useAppStore.getState().details.t1?.entries[1]).toEqual({ Agent: "hi there!" });
    expect(mocks.getThread).toHaveBeenCalledTimes(1);
    mocks.getThread.mockResolvedValueOnce(detail([user, { Agent: "hi there! And more" }]));
    append(13, " more");
    await vi.waitFor(() => expect(useAppStore.getState().details.t1?.entries[1]).toEqual({ Agent: "hi there! And more" }));
    expect(mocks.getThread).toHaveBeenCalledTimes(2);
  });

  describe("a session whose checkpoint is on this device, with its host connected", () => {
    const held = (contentVersion: number): Replica => ({
      hostId: "source",
      hostName: "Source",
      id: "t1",
      version: 13,
      guard: 0,
      contentVersion,
      floor: 0,
      summary: detail([user]).summary,
      projectName: null,
      checkpoint: { version: 12, savedAt: 3, branch: null, head: null, dirty: null, blocks: ["block"], chunks: [JSON.stringify([[user, 5, null]])] },
    });
    const connect = (change: Partial<ThreadDetail["summary"]> = {}) => {
      useAppStore.getState().upsertEnvironment({ id: "source", status: "open" });
      useAppStore.setState({ threads: { t1: { ...detail([]).summary, ...change } }, threadHosts: { t1: "source" } });
    };

    it("shows it before the host answers, then the host's answer", async () => {
      connect();
      replicas.set(replicaKey("source", "t1"), held(12));
      const get = deferred<ThreadDetail>();
      mocks.getThread.mockReturnValue(get.promise);
      const loading = loadThread("t1");
      expect(useAppStore.getState().details.t1?.entries).toEqual([user]);
      get.resolve(detail([user, agent]));
      await loading;
      expect(useAppStore.getState().details.t1?.entries).toEqual([user, agent]);
      expect(useAppStore.getState().details.t1?.state).not.toBeNull();
      expect(useAppStore.getState().details.t1?.seeded).toBeUndefined();
    });

    it.each([
      ["its conversation moved on since", 13, {}],
      ["the host reports later activity", 12, { lastActivity: Number.MAX_SAFE_INTEGER }],
      ["a turn is running", 12, { status: "working" as const }],
    ])("shows it while the host answers even when %s", (_why, contentVersion, change) => {
      connect(change);
      replicas.set(replicaKey("source", "t1"), held(contentVersion));
      mocks.getThread.mockReturnValue(new Promise(() => {}));
      void loadThread("t1");
      expect(mocks.getThread).toHaveBeenCalled();
      expect(useAppStore.getState().details.t1).toMatchObject({ entries: [user], seeded: true });
      // Lets go of the fetch that never answers, or the next case would join it.
      releaseThread("t1");
    });

    it("retains only the last couple of primed checkpoint parses, then re-parses from chunks", async () => {
      const checkpointOf = (version: number) => ({
        version,
        savedAt: 3,
        branch: null,
        head: null,
        dirty: null,
        blocks: ["block"],
        chunks: [JSON.stringify([[user, 5, null]])],
      });
      const primed = checkpointOf(12);
      const replica: Replica = {
        hostId: "source",
        hostName: "Source",
        id: "t1",
        version: 13,
        guard: 0,
        contentVersion: 12,
        floor: 0,
        summary: detail([user]).summary,
        projectName: null,
        checkpoint: primed,
      };
      // Prime this checkpoint with rows its chunks do not hold, then push it out of the small cache.
      primeCheckpointDetail(primed, [[agent, null, null]]);
      primeCheckpointDetail(checkpointOf(13), [[agent, null, null]]);
      primeCheckpointDetail(checkpointOf(14), [[agent, null, null]]);

      useAppStore.getState().upsertEnvironment({ id: "source", status: "offline" });
      useAppStore.setState({ threads: { t1: detail([]).summary }, threadHosts: { t1: "source" } });
      replicas.set(replicaKey("source", "t1"), replica);

      await loadThread("t1");
      // Evicted from the bounded cache, the detail is parsed from the chunks again, not the primed rows.
      expect(useAppStore.getState().details.t1?.entries).toEqual([user]);
      replicas.delete(replicaKey("source", "t1"));
    });

    it("keeps a checkpoint's revision when shown offline, then sends it on the next refresh", async () => {
      useAppStore.getState().upsertEnvironment({ id: "source", status: "offline" });
      useAppStore.setState({ threads: { t1: detail([]).summary }, threadHosts: { t1: "source" } });
      replicas.set(replicaKey("source", "t1"), held(12));

      await loadThread("t1");
      expect(mocks.getThread).not.toHaveBeenCalled();
      expect(useAppStore.getState().details.t1).toMatchObject({ entries: [user], contentVersion: 12 });

      connect();
      mocks.getThread.mockResolvedValueOnce({
        summary: detail([]).summary,
        entries: [],
        state: state(),
        contentVersion: 12,
        unchanged: true,
      });
      await loadThread("t1", { refresh: true });
      expect(mocks.getThread).toHaveBeenLastCalledWith("t1", 12);
      expect(useAppStore.getState().details.t1?.entries).toEqual([user]);
    });
  });

  it("passes cached contentVersion on switch-back and preserves entries reference when unchanged", async () => {
    mocks.getThread.mockResolvedValueOnce({ ...detail([user, agent]), contentVersion: 7 });
    await loadThread("t1");
    const originalEntries = useAppStore.getState().details.t1?.entries;
    releaseThread("t1");

    mocks.getThread.mockResolvedValueOnce({
      summary: detail([user, agent]).summary,
      entries: [],
      state: state(),
      contentVersion: 7,
      unchanged: true,
    });
    await loadThread("t1");
    expect(mocks.getThread).toHaveBeenLastCalledWith("t1", 7);
    expect(useAppStore.getState().details.t1?.entries).toBe(originalEntries);
    expect(useAppStore.getState().details.t1?.seeded).toBeUndefined();
  });

  it("applies a frame batch in a single store commit via routeEvents", async () => {
    mocks.getThread.mockResolvedValueOnce(detail([user]));
    await loadThread("t1");
    let commits = 0;
    const unsub = useAppStore.subscribe(() => {
      commits += 1;
    });
    try {
      routeEvents([
        { hostId: "env-1", event: { type: "entry", threadId: "t1", index: 1, entry: { Agent: "Hello" } } },
        { hostId: "env-1", event: { type: "append", threadId: "t1", index: 1, at: 5, text: " world" } },
        { hostId: "env-1", event: { type: "append", threadId: "t1", index: 1, at: 11, text: "!" } },
      ]);
    } finally {
      unsub();
    }
    expect(commits).toBe(1);
    expect(useAppStore.getState().details.t1?.entries[1]).toEqual({ Agent: "Hello world!" });
  });

  describe("warm parked threads", () => {
    /** The detail answer for a thread id, whose summary names that id. */
    const detailFor = (id: string): ThreadDetail => ({ ...detail([user]), summary: { ...detail([user]).summary, id } });

    /** Opens `id` the way the selection does: park the previous, activate the next, load it. */
    const open = async (id: string, previous: string | null = null) => {
      if (previous !== null) parkThread(previous);
      activateThread(id);
      await loadThread(id);
    };

    it("keeps a parked thread subscribed and applying live events", async () => {
      mocks.getThread.mockResolvedValue(detail([user]));
      await open("t1");
      parkThread("t1");

      expect(mocks.unsubscribeThread).not.toHaveBeenCalled();
      expect(useAppStore.getState().openThreads).toEqual(["t1"]);

      // Viewing something else meanwhile, its events still land on the parked conversation.
      routeEvent({ type: "entry", threadId: "t1", index: 1, entry: agent }, "env-1");
      expect(useAppStore.getState().details.t1?.entries).toEqual([user, agent]);
    });

    it("returns to a parked thread with no refetch and no wipe", async () => {
      mocks.getThread.mockResolvedValue(detail([user]));
      await open("t1");
      parkThread("t1");
      const live = useAppStore.getState().details.t1;

      await loadThread("t1");
      expect(mocks.getThread).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().details.t1).toBe(live);
    });

    it("refreshes a parked thread on reconnect like any open thread", async () => {
      mocks.getThread.mockResolvedValue(detail([user]));
      await open("t1");
      parkThread("t1");

      mocks.getThread.mockResolvedValueOnce(detail([user, agent]));
      await loadThread("t1", { refresh: true });
      expect(mocks.getThread).toHaveBeenCalledTimes(2);
      expect(useAppStore.getState().details.t1?.entries).toEqual([user, agent]);
      expect(useAppStore.getState().openThreads).toEqual(["t1"]);
    });

    it("evicts the least-recently-parked thread past WARM_LIMIT", async () => {
      mocks.getThread.mockImplementation((id: string) => Promise.resolve(detailFor(id)));
      const ids = ["t1", "t2", "t3", "t4", "t5", "t6"];
      for (const [index, id] of ids.entries()) await open(id, index === 0 ? null : ids[index - 1]!);

      expect(WARM_LIMIT).toBe(5);
      expect(mocks.unsubscribeThread.mock.calls).toEqual([["t1"]]);
      expect(useAppStore.getState().openThreads).toEqual(["t2", "t3", "t4", "t5", "t6"]);
      expect(useAppStore.getState().details.t1).toBeUndefined();
      expect(useAppStore.getState().details.t6).toBeDefined();
    });

    it("evicts by touch recency: returning to a thread protects it", async () => {
      mocks.getThread.mockImplementation((id: string) => Promise.resolve(detailFor(id)));
      const ids = ["t1", "t2", "t3", "t4", "t5"];
      for (const [index, id] of ids.entries()) await open(id, index === 0 ? null : ids[index - 1]!);

      // Back to t1: already live, so no fetch, and t1 becomes the most recently used.
      await open("t1", "t5");
      expect(mocks.getThread).toHaveBeenCalledTimes(5);
      expect(mocks.unsubscribeThread).not.toHaveBeenCalled();

      await open("t6", "t1");
      expect(mocks.unsubscribeThread.mock.calls).toEqual([["t2"]]);
      expect(useAppStore.getState().openThreads).toEqual(["t1", "t3", "t4", "t5", "t6"]);
    });

    it("drops a deleted parked thread from the warm set without leaking a slot", async () => {
      mocks.getThread.mockImplementation((id: string) => Promise.resolve(detailFor(id)));
      const ids = ["t1", "t2", "t3", "t4", "t5"];
      for (const [index, id] of ids.entries()) await open(id, index === 0 ? null : ids[index - 1]!);

      // t2 is parked; the host deletes it.
      routeEvent({ type: "threadRemoved", seq: 1, id: "t2" }, "env-1");
      expect(useAppStore.getState().openThreads).toEqual(["t1", "t3", "t4", "t5"]);
      expect(useAppStore.getState().details.t2).toBeUndefined();

      // The freed slot means a sixth thread evicts no one.
      await open("t6", "t5");
      expect(mocks.unsubscribeThread).not.toHaveBeenCalled();
      expect(useAppStore.getState().openThreads).toEqual(["t1", "t3", "t4", "t5", "t6"]);
    });
  });
});

describe("a session whose host is reachable through a live relay", () => {
  const detailFor = (id: string, entries: Entry[] = [user]): ThreadDetail => ({
    ...detail(entries),
    summary: { ...detail(entries).summary, id },
  });

  it("opens live through the relay instead of the frozen checkpoint view", async () => {
    relayReachesBeta();
    // A checkpoint on this device would be the frozen view; the relay answers threads.get live instead.
    replicas.set(replicaKey("env-b", "t1"), {
      hostId: "env-b",
      hostName: "Beta",
      id: "t1",
      version: 13,
      guard: 0,
      contentVersion: 12,
      floor: 0,
      summary: detailFor("t1").summary,
      projectName: null,
      checkpoint: {
        version: 12,
        savedAt: 3,
        branch: null,
        head: null,
        dirty: null,
        blocks: ["block"],
        chunks: [JSON.stringify([[user, null, null]])],
      },
    });
    mocks.getThread.mockResolvedValue(detailFor("t1", [user, agent]));

    await loadThread("t1");

    // The fetch went out (over the relay) and its answer replaced the seeded checkpoint.
    expect(mocks.getThread).toHaveBeenCalledWith("t1", 12);
    expect(useAppStore.getState().details.t1?.entries).toEqual([user, agent]);
    expect(useAppStore.getState().details.t1?.state).not.toBeNull();
    // The relay holds a subscription covering the open conversation, workspace included.
    expect(mocks.meshSubscribe).toHaveBeenCalledWith("env-a", "env-b", {
      threadIds: ["t1"],
      workspace: true,
      appends: true,
      lazyImages: true,
    });
    replicas.delete(replicaKey("env-b", "t1"));
  });

  it("keeps the subscription covering the open threads and unsubscribes when the last one leaves", async () => {
    relayReachesBeta();
    useAppStore.setState({ threadHosts: { t1: "env-b", t2: "env-b" } });
    mocks.getThread.mockImplementation((id: string) => Promise.resolve(detailFor(id)));

    await loadThread("t1");
    expect(mocks.meshSubscribe).toHaveBeenLastCalledWith(
      "env-a",
      "env-b",
      expect.objectContaining({ threadIds: ["t1"] }),
    );

    await loadThread("t2");
    expect(mocks.meshSubscribe).toHaveBeenLastCalledWith(
      "env-a",
      "env-b",
      expect.objectContaining({ threadIds: ["t1", "t2"] }),
    );

    releaseThread("t1");
    expect(mocks.meshSubscribe).toHaveBeenLastCalledWith(
      "env-a",
      "env-b",
      expect.objectContaining({ threadIds: ["t2"] }),
    );
    expect(mocks.meshUnsubscribe).not.toHaveBeenCalled();

    releaseThread("t2");
    // The unsubscribe for the last conversation waits for the subscribe still in flight to settle, then goes
    // out as the one follow-up: there is no subscription to kill before it exists.
    await vi.waitFor(() => expect(mocks.meshUnsubscribe).toHaveBeenCalledWith("env-a", "env-b"));
  });

  it("restores the previous subscription record when an update is rejected, so closing all still unsubscribes", async () => {
    relayReachesBeta();
    useAppStore.setState({ threadHosts: { t1: "env-b", t2: "env-b" } });
    mocks.getThread.mockImplementation((id: string) => Promise.resolve(detailFor(id)));

    await loadThread("t1");
    await vi.waitFor(() => expect(mocks.meshSubscribe).toHaveBeenCalledTimes(1));
    await new Promise((done) => setTimeout(done, 0));

    // Updating the established subscription to cover t2 is rejected by the relay.
    mocks.meshSubscribe.mockRejectedValueOnce(new Error("relay down"));
    await loadThread("t2");
    await vi.waitFor(() => expect(mocks.meshSubscribe).toHaveBeenCalledTimes(2));
    await new Promise((done) => setTimeout(done, 0));

    // The record for the still-established t1 subscription was restored: releasing t2 needs no new subscribe.
    mocks.meshSubscribe.mockClear();
    releaseThread("t2");
    await new Promise((done) => setTimeout(done, 0));
    expect(mocks.meshSubscribe).not.toHaveBeenCalled();

    // And releasing the last thread unsubscribes the relay subscription cleanly.
    releaseThread("t1");
    expect(mocks.meshUnsubscribe).toHaveBeenCalledWith("env-a", "env-b");
  });

  it("subscribes nothing when the host is directly open", async () => {
    useAppStore.getState().upsertEnvironment({ id: "env-b", status: "open" });
    useAppStore.setState({ threadHosts: { t1: "env-b" } });
    mocks.getThread.mockResolvedValue(detailFor("t1"));

    await loadThread("t1");

    expect(mocks.getThread).toHaveBeenCalled();
    expect(mocks.meshSubscribe).not.toHaveBeenCalled();
  });

  it("coalesces two conversations opened at once into one subscribe plus at most one update", async () => {
    relayReachesBeta();
    useAppStore.setState({ threadHosts: { t1: "env-b", t2: "env-b" } });
    mocks.getThread.mockImplementation((id: string) => Promise.resolve(detailFor(id)));
    // The first subscribe stays in flight while the second conversation opens, as boot's parallel loadThread
    // calls do.
    let resolveSubscribe!: (value: unknown) => void;
    mocks.meshSubscribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubscribe = resolve;
        }),
    );

    const first = loadThread("t1");
    const second = loadThread("t2");

    // One subscribe on its way, not two minted side by side.
    expect(mocks.meshSubscribe).toHaveBeenCalledTimes(1);
    expect(mocks.meshSubscribe).toHaveBeenLastCalledWith(
      "env-a",
      "env-b",
      expect.objectContaining({ threadIds: ["t1"] }),
    );

    resolveSubscribe({ subscriptionId: "sub-1", bootId: "b", seq: 1, liveId: "live-1" });
    await Promise.all([first, second]);

    // Exactly one follow-up update covers both conversations, reusing the established subscription.
    expect(mocks.meshSubscribe).toHaveBeenCalledTimes(2);
    expect(mocks.meshSubscribe).toHaveBeenLastCalledWith(
      "env-a",
      "env-b",
      expect.objectContaining({ threadIds: ["t1", "t2"] }),
    );
  });
});
