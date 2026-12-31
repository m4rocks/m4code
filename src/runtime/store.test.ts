import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { Project } from "@/protocol/Project";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { Welcome } from "@/protocol/Welcome";

import { api } from "./api";
import { useHosts } from "./hosts";
import { forgetHost, pendingCloses, queueClose, rememberHost, syncCloses } from "./sessionCache";
import { createAppStore, findLiveRelay, machineOf, patchThreadOptimistic, placeEntry, removeThreadOptimistic, useAppStore, type EnvironmentState } from "./store";
import { setClosed, setSnoozed } from "./writes";

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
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
    ...overrides,
  };
}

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

const project: Project = {
  id: "p1",
  name: "app",
  path: "/work/app",
  branch: "main",
  remote: null,
  trusted: true,
  addedAt: 1,
};

function welcome(): Welcome {
  return {
    host: {
      environmentId: "env-1",
      hostName: "studio",
      address: null,
      protocolVersion: 2,
      version: "1.0.0",
      capabilities: [],
      pairingOpen: false,
      machine: null,
    },
    home: "/home/me",
    projects: [project],
    threads: [thread()],
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    seq: 4,
  };
}

const user: Entry = { User: "hello" };
const agent: Entry = { Agent: "hi" };

describe("workspace store", () => {
  it("puts a session back with its host when the delete fails after the lists were rebuilt", () => {
    useAppStore.getState().applyEnvironmentWelcome("env-1", welcome());
    expect(useAppStore.getState().threadHosts.t1).toBe("env-1");
    const rollback = removeThreadOptimistic("t1");
    useAppStore.getState().applyEnvironmentEvent("env-1", { type: "peers", peers: [] });
    expect(useAppStore.getState().threadHosts.t1).toBeUndefined();
    rollback?.();
    expect(useAppStore.getState().threadHosts.t1).toBe("env-1");
    expect(useAppStore.getState().environments["env-1"]?.threads.t1?.title).toBe("Thread one");
  });

  it("lets a host event confirming an optimistic patch disarm its rollback", () => {
    useAppStore.getState().applyEnvironmentWelcome("env-1", welcome());
    const rollback = patchThreadOptimistic("t1", { title: "Optimistic" });
    expect(useAppStore.getState().threads.t1?.title).toBe("Optimistic");

    // The host confirms the same values in a new object: it replaces the optimistic one.
    const confirming = thread({ title: "Optimistic" });
    useAppStore.getState().applyEnvironmentEvent("env-1", { type: "thread", seq: 5, thread: confirming });
    expect(useAppStore.getState().threads.t1).toBe(confirming);

    // The late rejection path must not undo what the host accepted.
    rollback?.();
    expect(useAppStore.getState().threads.t1).toBe(confirming);

    useAppStore.getState().applyEnvironmentWelcome("env-1", welcome());
  });

  it("applies host.hello in one go", () => {
    const store = createAppStore();
    store.getState().applyEnvironmentWelcome("env-1", welcome());
    const state = store.getState();
    expect(state.welcome?.home).toBe("/home/me");
    expect(state.projects).toHaveLength(1);
    expect(state.threads.t1?.title).toBe("Thread one");
  });

  it("appends an entry when the index is the length", () => {
    const store = createAppStore();
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 0, entry: user });
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 1, entry: agent });
    expect(store.getState().details.t1?.entries).toEqual([user, agent]);
  });

  it("keeps how a message arrived, and drops it with a rewind", () => {
    const store = createAppStore();
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 0, entry: user, origin: { kind: "steer" } });
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 1, entry: agent });
    // The same entry again without an origin (a resend) keeps the one it had.
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 0, entry: user });
    expect(store.getState().details.t1?.entryOrigins).toEqual([{ kind: "steer" }, null]);
    store.getState().applyEnvironmentEvent("env-1", { type: "truncate", threadId: "t1", len: 0 });
    expect(store.getState().details.t1?.entryOrigins).toEqual([]);
  });

  it("replaces an entry when the index is inside", () => {
    const store = createAppStore();
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 0, entry: user });
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 1, entry: agent });
    const updated: Entry = { Agent: "hi again" };
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 1, entry: updated });
    expect(store.getState().details.t1?.entries).toEqual([user, updated]);
  });

  it("leaves the conversation alone when an entry index skips past the end", () => {
    const store = createAppStore();
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 0, entry: user });
    store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index: 4, entry: agent });
    expect(store.getState().details.t1?.entries).toEqual([user]);
  });

  it("reports a skipped entry as a gap instead of filing it at the wrong index", () => {
    expect(placeEntry([user], 1, agent)).toEqual({ entries: [user, agent], missed: false });
    expect(placeEntry([user], 0, agent)).toEqual({ entries: [agent], missed: false });
    expect(placeEntry([user], 2, agent)).toEqual({ entries: [user], missed: true });
  });

  it("cuts the conversation on truncate", () => {
    const store = createAppStore();
    for (const [index, entry] of [user, agent, { Agent: "third" } as Entry].entries()) {
      store.getState().applyEnvironmentEvent("env-1", { type: "entry", threadId: "t1", index, entry });
    }
    store.getState().applyEnvironmentEvent("env-1", { type: "truncate", threadId: "t1", len: 2 });
    expect(store.getState().details.t1?.entries).toEqual([user, agent]);
  });

  it("replaces the session state", () => {
    const store = createAppStore();
    const next = state();
    next.mode = "plan";
    store.getState().applyEnvironmentEvent("env-1", { type: "state", threadId: "t1", state: next });
    expect(store.getState().details.t1?.state?.mode).toBe("plan");
  });

  it("upserts and removes thread summaries", () => {
    const store = createAppStore();
    store.getState().applyEnvironmentEvent("env-1", { type: "thread", seq: 1, thread: thread() });
    store.getState().applyEnvironmentEvent("env-1", { type: "thread", seq: 2, thread: thread({ title: "Renamed" }) });
    expect(store.getState().threads.t1?.title).toBe("Renamed");
    store.getState().applyEnvironmentEvent("env-1", { type: "threadRemoved", seq: 3, id: "t1" });
    expect(store.getState().threads.t1).toBeUndefined();
  });

  it("replaces the workspace lists", () => {
    const store = createAppStore();
    store.getState().applyEnvironmentEvent("env-1", { type: "projects", seq: 1, projects: [project] });
    store.getState().applyEnvironmentEvent("env-1", { type: "usage", windows: [] });
    store.getState().applyEnvironmentEvent("env-1", { type: "settings", settings: { theme: "dark" } });
    expect(store.getState().projects).toEqual([project]);
    expect(store.getState().settings).toEqual({ theme: "dark" });
  });

  it("merges sessions and projects across multiple connected environments and tracks ownership", () => {
    const store = createAppStore();
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.host.hostName = "Alpha";
    wA.projects = [{ ...project, id: "pA", name: "alpha-app" }];
    wA.threads = [thread({ id: "tA", projectId: "pA", title: "Alpha task" })];

    const wB = welcome();
    wB.host.environmentId = "env-b";
    wB.host.hostName = "Beta";
    wB.projects = [{ ...project, id: "pB", name: "beta-app" }];
    wB.threads = [thread({ id: "tB", projectId: "pB", title: "Beta task" })];

    store.getState().applyEnvironmentWelcome("local", wA, { isLocal: true, url: "ws://127.0.0.1:1/ws" });
    store.getState().applyEnvironmentWelcome("env-b", wB, { isLocal: false, url: "ws://100.64.0.2:8734/ws" });

    expect(Object.keys(store.getState().threads).sort()).toEqual(["tA", "tB"]);
    expect(store.getState().threadHosts).toEqual({ tA: "env-a", tB: "env-b" });
    expect(store.getState().projectHosts).toEqual({ pA: "env-a", pB: "env-b" });
    expect(store.getState().primaryHostId).toBe("env-a");

    store.getState().removeEnvironment("env-b");
    expect(Object.keys(store.getState().threads)).toEqual(["tA"]);
    expect(store.getState().threadHosts).toEqual({ tA: "env-a" });
  });

  it("knows what a desktop runs on from itself, a linked desktop, or before it went away", () => {
    const store = createAppStore();
    const host = welcome();
    host.host = { ...host.host, environmentId: "own", machine: "laptop" };
    host.peers = [{ hostId: "linked", hostName: "Linked", address: "", linked: true, reachable: false, lastReachedAt: null, lastError: null, viaHostId: null, machine: "desktop", clients: [], threads: [] }];
    store.getState().applyEnvironmentWelcome("own", host);
    rememberHost("gone", "Gone", [], "laptop");
    expect(["own", "linked", "gone", "unknown"].map((id) => machineOf(store.getState(), id))).toEqual(["laptop", "desktop", "laptop", null]);
    forgetHost("gone");
  });

  it("keeps a relayed close over a disconnected desktop's last welcome", () => {
    const store = createAppStore();
    const buzzard = welcome();
    buzzard.host.environmentId = "buzzard";
    buzzard.threads = [thread({ id: "away-thread" })];
    store.getState().applyEnvironmentWelcome("buzzard", buzzard);
    store.getState().setEnvironmentStatus("buzzard", "offline");
    queueClose("buzzard", buzzard.threads[0]!, 100);
    store.getState().applyEnvironmentWelcome("viglen", { ...welcome(), host: { ...welcome().host, environmentId: "viglen" } });
    expect(store.getState().threads["away-thread"]?.closedAt).toBe(100);
    forgetHost("buzzard");
  });

  it("keeps an offline close across fresh session lists until undone", async () => {
    rememberHost("away", "Away", [thread({ id: "offline" })]);
    useAppStore.getState().applyEnvironmentWelcome("env-a", welcome());
    setClosed("offline", true);
    const fresh = createAppStore();
    fresh.getState().applyEnvironmentWelcome("env-a", welcome());
    expect(fresh.getState().threads.offline?.closedAt).toEqual(expect.any(Number));
    setClosed("offline", false);
    fresh.getState().applyEnvironmentWelcome("env-a", welcome());
    expect(fresh.getState().threads.offline?.closedAt).toBeNull();
    const triage = vi.fn(async () => null);
    await syncCloses("away", [thread({ id: "offline" })], triage);
    expect(triage).not.toHaveBeenCalled();
    expect(pendingCloses("away")).toEqual([]);
    forgetHost("away");
  });

  it("retries an offline close on reconnect but leaves newer work alone", async () => {
    const rows = [thread(), thread({ id: "busy" })];
    for (const row of rows) queueClose("away", row, 100);
    const triage = vi.fn(async () => null).mockRejectedValueOnce(new Error("disconnected"));
    const updated = [thread(), thread({ id: "busy", lastActivity: 3 })];
    await syncCloses("away", updated, triage);
    expect(triage.mock.calls).toEqual([["t1", "close"]]);
    await syncCloses("away", updated, triage);
    expect(triage).toHaveBeenCalledTimes(2);
    expect(pendingCloses("away")).toEqual([]);
  });

  it("keeps an offline snooze and wake, and sends the latest on reconnect", async () => {
    const away = () => thread({ id: "offline" });
    rememberHost("away", "Away", [away()]);
    useAppStore.getState().applyEnvironmentWelcome("env-a", welcome());
    const until = Date.now() + 60_000;
    setSnoozed("offline", until);
    const fresh = createAppStore();
    fresh.getState().applyEnvironmentWelcome("env-a", welcome());
    expect(fresh.getState().threads.offline).toMatchObject({ snoozedUntil: until, closedAt: null });

    const triage = vi.fn(async () => null);
    await syncCloses("away", [away()], triage);
    expect(triage.mock.calls).toEqual([["offline", "snooze", until]]);
    expect(pendingCloses("away")).toEqual([]);

    // Waking a session that the desktop has as snoozed, and snoozing one it has as closed.
    setSnoozed("offline", null);
    // Not the same as a reopen, which a desktop from before snoozes travelled would take it for.
    expect(pendingCloses("away")).toMatchObject([{ closedAt: null, snoozedUntil: 0 }]);
    fresh.getState().applyEnvironmentWelcome("env-a", welcome());
    expect(fresh.getState().threads.offline?.snoozedUntil).toBeNull();
    triage.mockClear();
    await syncCloses("away", [{ ...away(), snoozedUntil: until }], triage);
    expect(triage.mock.calls).toEqual([["offline", "unsnooze"]]);
    setSnoozed("offline", until);
    triage.mockClear();
    await syncCloses("away", [{ ...away(), closedAt: 5 }], triage);
    expect(triage.mock.calls).toEqual([["offline", "snooze", until]]);
    forgetHost("away");
  });

  it("keeps a newer snooze chosen while an older choice was being sent", async () => {
    const row = thread();
    queueClose("away", row, null, 100);
    await syncCloses("away", [row], async () => {
      queueClose("away", row, null, 200);
      return null;
    });
    expect(pendingCloses("away")).toMatchObject([{ snoozedUntil: 200 }]);
    forgetHost("away");
  });

  it("triages through a live relay when the owner is away, and queues only when no relay reaches it", () => {
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
    forgetHost("env-b");
    const triage = vi.spyOn(api, "triageThread").mockResolvedValue(null);
    try {
      // The owner desktop is away, but the window's own host relays live calls to it.
      const owner = welcome();
      owner.host.environmentId = "env-b";
      owner.host.hostName = "Beta";
      owner.projects = [];
      owner.threads = [thread({ id: "tB", title: "On Beta" })];
      useAppStore.getState().applyEnvironmentWelcome("env-b", owner);
      useAppStore.getState().setEnvironmentStatus("env-b", "offline");

      const relayed: PeerSummary = {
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
      };
      useAppStore.getState().upsertEnvironment({ id: "env-a", name: "Alpha", isLocal: true, status: "open" });
      const relay = welcome();
      relay.host.environmentId = "env-a";
      relay.host.hostName = "Alpha";
      relay.host.capabilities = ["peer-proxy-v1", "peer-live-v1"];
      relay.projects = [];
      relay.threads = [];
      relay.peers = [relayed];
      useAppStore.getState().applyEnvironmentWelcome("env-a", relay, { isLocal: true });

      expect(useAppStore.getState().threadHosts.tB).toBe("env-b");
      expect(findLiveRelay("env-b", useAppStore.getState().environments)?.viaHostId).toBe("env-a");

      setClosed("tB", true);
      expect(triage).toHaveBeenCalledWith("tB", "close");
      expect(pendingCloses("env-b")).toEqual([]);

      const until = Date.now() + 60_000;
      setSnoozed("tB", until);
      expect(triage).toHaveBeenCalledWith("tB", "snooze", until);
      expect(pendingCloses("env-b")).toEqual([]);

      // With the relay gone, the same away desktop keeps the choice queued instead of sending it.
      useAppStore.getState().removeEnvironment("env-a");
      triage.mockClear();
      setClosed("tB", false);
      expect(triage).not.toHaveBeenCalled();
      expect(pendingCloses("env-b")).toMatchObject([{ id: "tB", closedAt: null }]);
    } finally {
      triage.mockRestore();
      useAppStore.getState().removeEnvironment("env-a");
      useAppStore.getState().removeEnvironment("env-b");
      forgetHost("env-b");
    }
  });

  it("lists the sessions of a desktop it is not connected to, as a peer passed them on or as remembered", () => {
    const store = createAppStore();
    const peer = {
      hostId: "env-c",
      hostName: "Gamma",
      address: "https://gamma.tail.ts.net:8734",
      linked: true,
      reachable: false,
      lastReachedAt: null,
      lastError: null,
      viaHostId: null,
      machine: null,
      clients: [],
      threads: [
        thread({ id: "tC", title: "On Gamma", status: "working" }),
        thread({ id: "tC-closed", title: "Closed on Gamma", closedAt: 100 }),
      ],
    };
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.threads = [thread({ id: "tA" })];
    wA.peers = [peer];
    rememberHost("env-d", "Delta", [thread({ id: "tD" }), thread({ id: "tD-closed", closedAt: 200 })]);
    store.getState().applyEnvironmentWelcome("env-a", wA, { isLocal: false });

    expect(store.getState().threadHosts).toEqual({
      tA: "env-a",
      tC: "env-c",
      "tC-closed": "env-c",
      tD: "env-d",
      "tD-closed": "env-d",
    });
    expect(store.getState().threads["tC-closed"]?.closedAt).toBe(100);
    expect(store.getState().threads["tD-closed"]?.closedAt).toBe(200);
    // A turn its desktop was in when last heard of is not running for all this client knows.
    expect(store.getState().threads.tC?.status).toBe("stopped");
    expect(store.getState().remoteHosts).toEqual({
      "env-c": { name: "Gamma", away: "offline" },
      "env-d": { name: "Delta", away: "offline" },
    });

    // Once connected, a desktop's own list is the whole truth: what the peer last heard of it goes.
    const wC = welcome();
    wC.host.environmentId = "env-c";
    wC.threads = [thread({ id: "tC2" })];
    store.getState().applyEnvironmentWelcome("env-c", wC, { isLocal: false });
    expect(store.getState().threadHosts).toEqual({ tA: "env-a", tC2: "env-c", tD: "env-d", "tD-closed": "env-d" });
    expect(store.getState().remoteHosts).toEqual({ "env-d": { name: "Delta", away: "offline" } });
    forgetHost("env-d");
  });

  it("reads limits and settings from a connected host when the first one paired never connects", () => {
    // A phone has no local host: it mounts each saved desktop, and the first listed may be off.
    const store = createAppStore();
    store.getState().upsertEnvironment({ id: "env-off", name: "Asleep", isLocal: false, status: "connecting" });
    store.getState().upsertEnvironment({ id: "env-on", name: "Awake", isLocal: false, status: "connecting" });
    store.getState().setEnvironmentStatus("env-off", "offline");

    const awake = welcome();
    awake.host.environmentId = "env-on";
    awake.harnesses = [{ harness: "claude" } as Welcome["harnesses"][number]];
    awake.usage = [{ harness: "claude" } as Welcome["usage"][number]];
    store.getState().applyEnvironmentWelcome("env-on", awake, { isLocal: false });
    store.getState().setEnvironmentStatus("env-on", "open");

    expect(store.getState().primaryHostId).toBe("env-on");
    expect(store.getState().harnesses).toHaveLength(1);
    expect(store.getState().usage).toHaveLength(1);
  });

  it("keeps the chosen host through a reconnect", () => {
    const store = createAppStore();
    for (const id of ["env-a", "env-b"]) {
      const w = welcome();
      w.host.environmentId = id;
      store.getState().upsertEnvironment({ id, name: id, isLocal: false, status: "connecting" });
      store.getState().applyEnvironmentWelcome(id, w, { isLocal: false });
      store.getState().setEnvironmentStatus(id, "open");
    }
    expect(store.getState().primaryHostId).toBe("env-a");

    store.getState().setEnvironmentStatus("env-a", "reconnecting");
    expect(store.getState().primaryHostId).toBe("env-a");
    store.getState().setEnvironmentStatus("env-a", "offline");
    expect(store.getState().primaryHostId).toBe("env-b");
  });

  it("preserves unrelated collection references on usage, settings, and single-thread events", () => {
    const store = createAppStore();
    store.getState().applyEnvironmentWelcome("env-1", welcome());
    const initial = store.getState();

    store.getState().applyEnvironmentEvent("env-1", { type: "usage", windows: [] });
    expect(store.getState().threads).toBe(initial.threads);
    expect(store.getState().projects).toBe(initial.projects);
    expect(store.getState().threadHosts).toBe(initial.threadHosts);
    expect(store.getState().projectHosts).toBe(initial.projectHosts);

    store.getState().applyEnvironmentEvent("env-1", {
      type: "thread",
      seq: 5,
      thread: thread({ title: "Updated" }),
    });
    expect(store.getState().projects).toBe(initial.projects);
    expect(store.getState().projectHosts).toBe(initial.projectHosts);
    expect(store.getState().threadHosts).toBe(initial.threadHosts);
    expect(store.getState().threads.t1?.title).toBe("Updated");
  });

  it("preserves threads and projects on conditional threadsUnchanged welcomes and skips thread rebuild on heartbeat-only peer updates", () => {
    const store = createAppStore();
    const peer = {
      hostId: "env-2",
      hostName: "Beta",
      address: "https://beta.tail.ts.net:8734",
      linked: true,
      reachable: true,
      lastReachedAt: 100,
      lastError: null,
      viaHostId: null,
      machine: null,
      clients: [],
      threads: [thread({ id: "t2", title: "On Beta" })],
    };
    store.getState().applyEnvironmentWelcome("env-1", {
      ...welcome(),
      bootId: "boot-1",
      seq: 4,
      peers: [peer],
    });
    const afterFull = store.getState();
    expect(afterFull.environments["env-1"]?.bootId).toBe("boot-1");
    expect(afterFull.environments["env-1"]?.lastSeq).toBe(4);

    // Heartbeat-only peer event (only lastReachedAt changed) must NOT rebuild merged threads.
    store.getState().applyEnvironmentEvent("env-1", {
      type: "peers",
      peers: [{ ...peer, lastReachedAt: 200 }],
    });
    expect(store.getState().threads).toBe(afterFull.threads);

    // Conditional welcome with threadsUnchanged=true keeps existing threads & projects intact without rebuilding.
    store.getState().applyEnvironmentWelcome("env-1", {
      ...welcome(),
      projects: [],
      threads: [],
      peers: [{ ...peer, lastReachedAt: 300 }],
      bootId: "boot-1",
      seq: 4,
      threadsUnchanged: true,
    });
    expect(store.getState().threads).toBe(afterFull.threads);
    expect(store.getState().projects).toBe(afterFull.projects);
    expect(store.getState().threads.t1?.title).toBe("Thread one");
    expect(store.getState().projects).toHaveLength(1);
  });

  it("incremental single-thread merge matches a full rebuild across hosts", () => {
    const store = createAppStore();
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.host.hostName = "Alpha";
    wA.threads = [thread({ id: "tA", title: "Alpha task" }), thread({ id: "shared", title: "From A", lastActivity: 5 })];
    const wB = welcome();
    wB.host.environmentId = "env-b";
    wB.host.hostName = "Beta";
    wB.threads = [thread({ id: "tB", title: "Beta task" })];
    store.getState().applyEnvironmentWelcome("env-a", wA, { isLocal: true });
    store.getState().applyEnvironmentWelcome("env-b", wB, { isLocal: false });
    store.getState().setEnvironmentStatus("env-a", "open");
    store.getState().setEnvironmentStatus("env-b", "open");

    // A thread event from env-b for a thread previously owned by env-a: owner change across hosts.
    // This takes the incremental mergeOneThread path in withThread.
    store.getState().applyEnvironmentEvent("env-b", {
      type: "thread",
      seq: 10,
      thread: thread({ id: "shared", title: "From B", lastActivity: 9 }),
    });
    const afterIncremental = store.getState();
    const incrementalThreads = { ...afterIncremental.threads };
    const incrementalHosts = { ...afterIncremental.threadHosts };

    // Now force a full rebuild by re-applying both welcomes with the current environment thread lists.
    // applyEnvironmentWelcome with threadsUnchanged undefined always triggers projectEnvironments with full rebuild.
    const envA = afterIncremental.environments["env-a"]!;
    const envB = afterIncremental.environments["env-b"]!;
    store.getState().applyEnvironmentWelcome("env-a", {
      ...wA,
      threads: Object.values(envA.threads),
      seq: envA.lastSeq ?? 4,
    }, { isLocal: true });
    store.getState().applyEnvironmentWelcome("env-b", {
      ...wB,
      threads: Object.values(envB.threads),
      seq: envB.lastSeq ?? 4,
    }, { isLocal: false });
    store.getState().setEnvironmentStatus("env-a", "open");
    store.getState().setEnvironmentStatus("env-b", "open");

    // The full rebuild must produce the same merged views as the incremental path.
    expect(store.getState().threads).toEqual(incrementalThreads);
    expect(store.getState().threadHosts).toEqual(incrementalHosts);
  });

  it("incremental merge matches full rebuild when a thread's owner goes offline and a peer fills in", () => {
    const store = createAppStore();
    const peer = {
      hostId: "env-c",
      hostName: "Gamma",
      address: "https://gamma.tail.ts.net:8734",
      linked: true,
      reachable: false,
      lastReachedAt: null,
      lastError: null,
      viaHostId: null,
      machine: null,
      clients: [],
      threads: [thread({ id: "tC", title: "On Gamma", status: "working" })],
    };
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.host.hostName = "Alpha";
    wA.threads = [thread({ id: "tA" })];
    wA.peers = [peer];
    store.getState().applyEnvironmentWelcome("env-a", wA, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");

    // env-a goes offline: its threads drop out of the live merge, the peer's copy of tC fills in via fill().
    store.getState().setEnvironmentStatus("env-a", "offline");
    const afterOffline = store.getState();
    const offlineThreads = { ...afterOffline.threads };
    const offlineHosts = { ...afterOffline.threadHosts };

    // Force a full rebuild via re-welcome; the result must match the incremental status-change path.
    const envA = afterOffline.environments["env-a"]!;
    store.getState().applyEnvironmentWelcome("env-a", {
      ...wA,
      threads: Object.values(envA.threads),
      peers: envA.peers,
      seq: envA.lastSeq ?? 4,
    }, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "offline");

    expect(store.getState().threads).toEqual(offlineThreads);
    expect(store.getState().threadHosts).toEqual(offlineHosts);
  });

  it("incremental merge matches full rebuild when a live host publishes a thread a remembered host also lists", () => {
    const store = createAppStore();
    rememberHost("env-old", "Old", [thread({ id: "tX", title: "Remembered", lastActivity: 3 })]);
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.host.hostName = "Alpha";
    wA.threads = [thread({ id: "tA" })];
    store.getState().applyEnvironmentWelcome("env-a", wA, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");

    // env-a publishes tX (previously only known from the remembered host): owner change from remembered to live.
    store.getState().applyEnvironmentEvent("env-a", {
      type: "thread",
      seq: 10,
      thread: thread({ id: "tX", title: "Live now", lastActivity: 9 }),
    });
    const afterIncremental = store.getState();
    const incrementalThreads = { ...afterIncremental.threads };
    const incrementalHosts = { ...afterIncremental.threadHosts };

    // Full rebuild via re-welcome.
    const envA = afterIncremental.environments["env-a"]!;
    store.getState().applyEnvironmentWelcome("env-a", {
      ...wA,
      threads: Object.values(envA.threads),
      seq: envA.lastSeq ?? 4,
    }, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");

    expect(store.getState().threads).toEqual(incrementalThreads);
    expect(store.getState().threadHosts).toEqual(incrementalHosts);
    forgetHost("env-old");
  });

  it("incremental merge matches full rebuild when a pending close fills a thread from an offline host", () => {
    const store = createAppStore();
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.host.hostName = "Alpha";
    wA.threads = [thread({ id: "tA" })];
    const wB = welcome();
    wB.host.environmentId = "env-b";
    wB.host.hostName = "Beta";
    wB.threads = [];

    rememberHost("env-r", "Remembered", [thread({ id: "tP", title: "Remembered", lastActivity: 1 })]);
    store.getState().applyEnvironmentWelcome("env-a", wA, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");
    store.getState().applyEnvironmentWelcome("env-b", wB, { isLocal: false });
    store.getState().setEnvironmentStatus("env-b", "offline");
    expect(store.getState().threadHosts.tP).toBe("env-r");

    const fromOffline = thread({ id: "tP", title: "Closed on Beta", lastActivity: 5, snoozedUntil: 50 });
    queueClose("env-b", fromOffline, 100);
    store.getState().applyEnvironmentEvent("env-b", { type: "thread", seq: 10, thread: fromOffline });
    const afterIncremental = store.getState();
    const incrementalThreads = { ...afterIncremental.threads };
    const incrementalHosts = { ...afterIncremental.threadHosts };
    expect(incrementalThreads.tP?.closedAt).toBe(100);
    expect(incrementalThreads.tP?.snoozedUntil).toBeNull();
    expect(incrementalHosts.tP).toBe("env-b");

    const envA = afterIncremental.environments["env-a"]!;
    const envB = afterIncremental.environments["env-b"]!;
    store.getState().applyEnvironmentWelcome("env-a", {
      ...wA,
      threads: Object.values(envA.threads),
      seq: envA.lastSeq ?? 4,
    }, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");
    store.getState().applyEnvironmentWelcome("env-b", {
      ...wB,
      threads: Object.values(envB.threads),
      seq: envB.lastSeq ?? 4,
    }, { isLocal: false });
    store.getState().setEnvironmentStatus("env-b", "offline");

    expect(store.getState().threads).toEqual(incrementalThreads);
    expect(store.getState().threadHosts).toEqual(incrementalHosts);
    forgetHost("env-b");
    forgetHost("env-r");
  });

  it("incremental merge matches full rebuild when a dismissed host would fill a thread", () => {
    const store = createAppStore();
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.host.hostName = "Alpha";
    wA.threads = [thread({ id: "tA" })];
    const wB = welcome();
    wB.host.environmentId = "env-b";
    wB.host.hostName = "Beta";
    wB.threads = [];

    rememberHost("env-r", "Remembered", [thread({ id: "tP", title: "Remembered", lastActivity: 1 })]);
    store.getState().applyEnvironmentWelcome("env-a", wA, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");
    store.getState().applyEnvironmentWelcome("env-b", wB, { isLocal: false });
    store.getState().setEnvironmentStatus("env-b", "offline");
    useHosts.getState().removeHost("env-b", true);

    store.getState().applyEnvironmentEvent("env-b", {
      type: "thread",
      seq: 10,
      thread: thread({ id: "tP", title: "Dismissed Beta", lastActivity: 9 }),
    });
    const afterIncremental = store.getState();
    const incrementalThreads = { ...afterIncremental.threads };
    const incrementalHosts = { ...afterIncremental.threadHosts };
    expect(incrementalThreads.tP?.title).toBe("Remembered");
    expect(incrementalHosts.tP).toBe("env-r");

    const envA = afterIncremental.environments["env-a"]!;
    const envB = afterIncremental.environments["env-b"]!;
    store.getState().applyEnvironmentWelcome("env-a", {
      ...wA,
      threads: Object.values(envA.threads),
      seq: envA.lastSeq ?? 4,
    }, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");
    store.getState().applyEnvironmentWelcome("env-b", {
      ...wB,
      threads: Object.values(envB.threads),
      seq: envB.lastSeq ?? 4,
    }, { isLocal: false });
    store.getState().setEnvironmentStatus("env-b", "offline");

    expect(store.getState().threads).toEqual(incrementalThreads);
    expect(store.getState().threadHosts).toEqual(incrementalHosts);
    useHosts.getState().undismissPeer("env-b");
    forgetHost("env-r");
  });

  it("incremental merge matches full rebuild when an offline host fills a stale busy status", () => {
    const store = createAppStore();
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.host.hostName = "Alpha";
    wA.threads = [thread({ id: "tA" })];
    const wB = welcome();
    wB.host.environmentId = "env-b";
    wB.host.hostName = "Beta";
    wB.threads = [];

    rememberHost("env-r", "Remembered", [thread({ id: "tP", title: "Remembered", lastActivity: 1 })]);
    store.getState().applyEnvironmentWelcome("env-a", wA, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");
    store.getState().applyEnvironmentWelcome("env-b", wB, { isLocal: false });
    store.getState().setEnvironmentStatus("env-b", "offline");

    store.getState().applyEnvironmentEvent("env-b", {
      type: "thread",
      seq: 10,
      thread: thread({ id: "tP", title: "Busy on Beta", status: "working", lastActivity: 5 }),
    });
    const afterIncremental = store.getState();
    const incrementalThreads = { ...afterIncremental.threads };
    const incrementalHosts = { ...afterIncremental.threadHosts };
    expect(incrementalThreads.tP?.status).toBe("stopped");
    expect(incrementalHosts.tP).toBe("env-b");

    const envA = afterIncremental.environments["env-a"]!;
    const envB = afterIncremental.environments["env-b"]!;
    store.getState().applyEnvironmentWelcome("env-a", {
      ...wA,
      threads: Object.values(envA.threads),
      seq: envA.lastSeq ?? 4,
    }, { isLocal: true });
    store.getState().setEnvironmentStatus("env-a", "open");
    store.getState().applyEnvironmentWelcome("env-b", {
      ...wB,
      threads: Object.values(envB.threads),
      seq: envB.lastSeq ?? 4,
    }, { isLocal: false });
    store.getState().setEnvironmentStatus("env-b", "offline");

    expect(store.getState().threads).toEqual(incrementalThreads);
    expect(store.getState().threadHosts).toEqual(incrementalHosts);
    forgetHost("env-r");
  });
});

describe("warm open threads", () => {
  it("keeps several open conversations' details independent in one batch", () => {
    const store = createAppStore();
    for (const id of ["t1", "t2", "t3"]) store.getState().openThread(id);
    store.getState().applyEnvironmentEvents([
      { hostId: "env-1", event: { type: "entry", threadId: "t1", index: 0, entry: user } },
      { hostId: "env-1", event: { type: "entry", threadId: "t2", index: 0, entry: agent } },
      { hostId: "env-1", event: { type: "entry", threadId: "t3", index: 0, entry: user } },
    ]);
    expect(store.getState().openThreads).toEqual(["t1", "t2", "t3"]);
    expect(store.getState().details.t1?.entries).toEqual([user]);
    expect(store.getState().details.t2?.entries).toEqual([agent]);
    expect(store.getState().details.t3?.entries).toEqual([user]);
  });

  it("drops only the removed thread from the open set and its details", () => {
    const store = createAppStore();
    for (const id of ["t1", "t2", "t3"]) store.getState().openThread(id);
    store.getState().applyEnvironmentEvents([
      { hostId: "env-1", event: { type: "entry", threadId: "t1", index: 0, entry: user } },
      { hostId: "env-1", event: { type: "entry", threadId: "t2", index: 0, entry: agent } },
    ]);
    store.getState().applyEnvironmentEvent("env-1", { type: "threadRemoved", seq: 1, id: "t2" });
    expect(store.getState().openThreads).toEqual(["t1", "t3"]);
    expect(store.getState().details.t2).toBeUndefined();
    expect(store.getState().details.t1?.entries).toEqual([user]);
  });

  it("drops a removed host's open threads but keeps another host's", () => {
    const store = createAppStore();
    const wA = welcome();
    wA.host.environmentId = "env-a";
    wA.threads = [thread({ id: "tA" })];
    const wB = welcome();
    wB.host.environmentId = "env-b";
    wB.threads = [thread({ id: "tB" })];
    store.getState().applyEnvironmentWelcome("env-a", wA, { isLocal: true });
    store.getState().applyEnvironmentWelcome("env-b", wB, { isLocal: false });
    store.getState().openThread("tA");
    store.getState().openThread("tB");
    store.getState().applyEnvironmentEvent("env-a", { type: "entry", threadId: "tA", index: 0, entry: user });
    store.getState().applyEnvironmentEvent("env-b", { type: "entry", threadId: "tB", index: 0, entry: agent });

    store.getState().removeEnvironment("env-b");
    expect(store.getState().openThreads).toEqual(["tA"]);
    expect(store.getState().details.tB).toBeUndefined();
    expect(store.getState().details.tA?.entries).toEqual([user]);
  });
});

describe("network access in the store", () => {
  beforeEach(() => {
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
  });

  const peer = (
    hostId: string,
    overrides: Partial<Welcome["peers"][number]> = {},
  ): Welcome["peers"][number] => ({
    hostId,
    hostName: hostId,
    address: "",
    linked: false,
    reachable: true,
    lastReachedAt: null,
    lastError: null,
    viaHostId: null,
    machine: null,
    clients: [],
    threads: [],
    ...overrides,
  });

  it("believes this window's own computer when it has Full access again", () => {
    useHosts.setState({ controlled: ["env-1"] });
    const store = createAppStore();
    const raised = welcome();
    raised.access = "full";
    raised.peers = [peer("env-2", { linked: true, access: "full" })];
    store.getState().applyEnvironmentWelcome("env-1", raised, { isLocal: true });
    expect(useHosts.getState().controlled).toEqual([]);
    expect(store.getState().environments["env-1"]?.peers).toHaveLength(1);
    // Another computer's word about itself is no reason.
    useHosts.setState({ controlled: ["env-3"] });
    store.getState().applyEnvironmentWelcome("env-3", { ...raised, host: { ...raised.host, environmentId: "env-3" } }, { isLocal: false });
    expect(useHosts.getState().controlled).toEqual(["env-3"]);
  });

  it("fills claims from Welcome and peers events, ignoring a controlled host's peer list", () => {
    const store = createAppStore();
    const first = welcome();
    first.access = "controlled";
    first.threads = [];
    first.peers = [
      peer("env-2", { access: "controlled", linked: true, threads: [thread({ id: "t-from-controlled-peer" })] }),
      peer("env-4"),
    ];
    store.getState().applyEnvironmentWelcome("env-1", first);
    expect(store.getState().environments["env-1"]?.access).toBe("controlled");
    expect(store.getState().environments["env-1"]?.peers).toEqual([]);
    expect(store.getState().environments["env-1"]?.claims).toEqual({
      "env-2": { access: "controlled", since: expect.any(Number) },
    });
    expect(store.getState().threads["t-from-controlled-peer"]).toBeUndefined();
    expect(useHosts.getState().controlled).toContain("env-1");

    store.getState().applyEnvironmentEvent("env-1", {
      type: "peers",
      access: "controlled",
      peers: [peer("env-3", { access: "full", linked: true, threads: [thread({ id: "t-from-event" })] })],
    });
    expect(store.getState().environments["env-1"]?.access).toBe("controlled");
    expect(store.getState().environments["env-1"]?.peers).toEqual([]);
    expect(store.getState().environments["env-1"]?.claims).toEqual({
      "env-3": { access: "full", since: expect.any(Number) },
    });
    expect(store.getState().threads["t-from-event"]).toBeUndefined();
    store.getState().setEnvironmentStatus("env-1", "offline");
    expect(store.getState().environments["env-1"]?.claims).toEqual({
      "env-3": { access: "full", since: expect.any(Number) },
    });
  });

  it("owner vouching from an old host without access", () => {
    const store = createAppStore();
    const old = welcome();
    old.threads = [];
    old.peers = [peer("env-2", { linked: true, threads: [thread({ id: "t-old-peer" })] })];
    store.getState().applyEnvironmentWelcome("env-1", old);
    expect(store.getState().environments["env-1"]?.access).toBe("full");
    expect(store.getState().environments["env-1"]?.claims).toEqual({});
    expect(store.getState().environments["env-1"]?.peers).toHaveLength(1);
    expect(store.getState().threads["t-old-peer"]).toBeDefined();
    expect(useHosts.getState().vouched["env-1"]).toEqual(["env-2"]);
  });

  it("does not merge or auto-connect peer lists on either side of a dispute", () => {
    const store = createAppStore();
    store.getState().upsertEnvironment({ id: "env-a", name: "A", status: "open" });
    const a = welcome();
    a.host.environmentId = "env-a";
    a.host.hostName = "A";
    a.threads = [];
    a.peers = [peer("env-c", { linked: true, threads: [thread({ id: "t-through-a" })] })];
    store.getState().applyEnvironmentWelcome("env-a", a);
    expect(store.getState().threads["t-through-a"]).toBeDefined();

    store.getState().upsertEnvironment({ id: "env-b", name: "B", status: "open" });
    const b = welcome();
    b.host.environmentId = "env-b";
    b.host.hostName = "B";
    b.threads = [];
    b.peers = [peer("env-a", { access: "controlled" })];
    store.getState().applyEnvironmentWelcome("env-b", b);
    expect(store.getState().environments["env-a"]?.peers).toEqual([]);
    expect(store.getState().environments["env-b"]?.peers).toEqual([]);
    expect(store.getState().threads["t-through-a"]).toBeUndefined();
  });
});

describe("environment errors and names", () => {
  beforeEach(() => {
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
  });

  it("records why an environment failed, and clears it once the host is open or welcomes us", () => {
    const store = createAppStore();
    store.getState().upsertEnvironment({ id: "env-1", name: "studio", status: "reconnecting" });
    expect(store.getState().environments["env-1"]?.lastError).toBeNull();

    store.getState().setEnvironmentError("env-1", "Pairing was revoked on that machine.");
    expect(store.getState().environments["env-1"]?.lastError).toBe("Pairing was revoked on that machine.");

    // A host that opens again has no failure left to explain.
    store.getState().setEnvironmentStatus("env-1", "open");
    expect(store.getState().environments["env-1"]?.lastError).toBeNull();

    store.getState().setEnvironmentError("env-1", "host.hello failed");
    store.getState().applyEnvironmentWelcome("env-1", welcome());
    expect(store.getState().environments["env-1"]?.lastError).toBeNull();

    // Setting an error on a host that is not mounted is a no-op.
    store.getState().setEnvironmentError("env-gone", "nope");
    expect(store.getState().environments["env-gone"]).toBeUndefined();
  });

  it("lists a saved host under its alias, and under its own name once the alias is cleared", () => {
    const store = createAppStore();
    useHosts.getState().addHost({ id: "env-1", name: "studio", url: "wss://studio.ts.net/ws", token: "t" });
    useHosts.getState().renameHost("env-1", "Work laptop");

    store.getState().applyEnvironmentWelcome("env-1", welcome());
    expect(store.getState().environments["env-1"]?.name).toBe("Work laptop");

    useHosts.getState().renameHost("env-1", null);
    store.getState().applyEnvironmentWelcome("env-1", welcome());
    expect(store.getState().environments["env-1"]?.name).toBe("studio");
  });
});

describe("findLiveRelay", () => {
  beforeEach(() => {
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
  });

  const env = (id: string, patch: Partial<EnvironmentState> = {}): EnvironmentState => ({
    id,
    name: id,
    url: "",
    address: null,
    isLocal: false,
    status: "open",
    welcome: null,
    projects: [],
    threads: {},
    harnesses: [],
    usage: [],
    settings: null,
    peers: [],
    ...patch,
  });
  const relayWelcome = { host: { capabilities: ["peer-proxy-v1", "peer-live-v1"] } } as unknown as Welcome;
  const livePeer = (hostId: string, patch: Record<string, unknown> = {}): PeerSummary =>
    ({
      hostId,
      hostName: hostId,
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
      ...patch,
    }) as PeerSummary;

  it("returns null while the target has a direct open connection", () => {
    const environments = {
      a: env("a", { welcome: relayWelcome, peers: [livePeer("b")] }),
      b: env("b"),
    };
    expect(findLiveRelay("b", environments)).toBeNull();
  });

  it("prefers the window's own host, then deterministic id order", () => {
    const environments = {
      zed: env("zed", { welcome: relayWelcome, peers: [livePeer("b")] }),
      alpha: env("alpha", { welcome: relayWelcome, peers: [livePeer("b")] }),
      local: env("local", { isLocal: true, welcome: relayWelcome, peers: [livePeer("b")] }),
    };
    expect(findLiveRelay("b", environments)?.viaHostId).toBe("local");
    const withoutLocal = { zed: environments.zed, alpha: environments.alpha };
    expect(findLiveRelay("b", withoutLocal)?.viaHostId).toBe("alpha");
  });

  it("refuses relays that lack the capabilities, the liveness, the link, the single hop, or the open socket", () => {
    expect(findLiveRelay("b", { a: env("a", { peers: [livePeer("b")] }) })).toBeNull();
    expect(
      findLiveRelay("b", { a: env("a", { welcome: relayWelcome, peers: [livePeer("b", { live: false })] }) }),
    ).toBeNull();
    expect(
      findLiveRelay("b", { a: env("a", { welcome: relayWelcome, peers: [livePeer("b", { linked: false })] }) }),
    ).toBeNull();
    expect(
      findLiveRelay("b", { a: env("a", { welcome: relayWelcome, peers: [livePeer("b", { viaHostId: "c" })] }) }),
    ).toBeNull();
    expect(
      findLiveRelay("b", { a: env("a", { status: "reconnecting", welcome: relayWelcome, peers: [livePeer("b")] }) }),
    ).toBeNull();
  });
});

describe("an indirect peer a live relay reaches", () => {
  beforeEach(() => {
    useHosts.setState({ hosts: [], dismissedPeerIds: [], pendingJoins: [], vouched: {}, controlled: [] });
  });

  const peerOnBeta = (patch: Record<string, unknown> = {}): PeerSummary =>
    ({
      hostId: "env-b",
      hostName: "Beta",
      address: "https://beta.tail.ts.net:8734",
      linked: true,
      reachable: true,
      lastReachedAt: null,
      lastError: null,
      viaHostId: null,
      machine: null,
      clients: [],
      threads: [thread({ id: "tB", title: "On Beta" })],
      live: true,
      liveCapabilities: ["peer-proxy-v1", "peer-live-v1"],
      ...patch,
    }) as PeerSummary;

  const welcomeFromAlpha = (peer: PeerSummary): Welcome => {
    const w = welcome();
    w.host.environmentId = "env-a";
    w.host.capabilities = ["peer-proxy-v1", "peer-live-v1"];
    w.threads = [];
    w.peers = [peer];
    return w;
  };

  it("marks the peer reachable through the relay instead of away", () => {
    const store = createAppStore();
    store.getState().upsertEnvironment({ id: "env-a", name: "Alpha", isLocal: true, status: "open" });
    store.getState().applyEnvironmentWelcome("env-a", welcomeFromAlpha(peerOnBeta()), { isLocal: true });

    expect(store.getState().threadHosts.tB).toBe("env-b");
    expect(store.getState().remoteHosts["env-b"]).toEqual({ name: "Beta", away: null, liveVia: "env-a" });
  });

  it("drops the marking when the relay's peer list stops naming the peer live", () => {
    const store = createAppStore();
    store.getState().upsertEnvironment({ id: "env-a", name: "Alpha", isLocal: true, status: "open" });
    store.getState().applyEnvironmentWelcome("env-a", welcomeFromAlpha(peerOnBeta()), { isLocal: true });
    expect(store.getState().remoteHosts["env-b"]?.liveVia).toBe("env-a");

    store.getState().applyEnvironmentEvent("env-a", { type: "peers", peers: [peerOnBeta({ live: false })] });

    expect(store.getState().remoteHosts["env-b"]).toEqual({ name: "Beta", away: "notConnected" });
  });

  it("leaves a peer no relay reaches marked away as before", () => {
    const store = createAppStore();
    store.getState().upsertEnvironment({ id: "env-a", name: "Alpha", isLocal: true, status: "open" });
    store.getState().applyEnvironmentWelcome("env-a", welcomeFromAlpha(peerOnBeta({ live: false })), { isLocal: true });

    expect(store.getState().remoteHosts["env-b"]).toEqual({ name: "Beta", away: "notConnected" });
  });
});
