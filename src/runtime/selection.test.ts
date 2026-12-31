import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadState } from "@/protocol/ThreadState";

import { clearCachedThreads } from "./details";
import { resetSelectionRestore, restoreToThread, tryRestoreSelection, useSelection } from "./selection";
import { useAppStore } from "./store";

const mocks = vi.hoisted(() => ({
  getThread: vi.fn(),
  unsubscribeThread: vi.fn(),
  triageThread: vi.fn(),
}));

vi.mock("@/runtime/api", () => ({
  api: {
    getThread: (id: string) => mocks.getThread(id),
    unsubscribeThread: (id: string) => mocks.unsubscribeThread(id),
    triageThread: (id: string, action: string) => mocks.triageThread(id, action),
  },
}));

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

function detail(id: string, entries: Entry[]): ThreadDetail {
  return {
    summary: {
      id,
      projectId: null,
      cwd: "/work/app",
      title: `Thread ${id}`,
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

beforeEach(() => {
  mocks.getThread.mockReset().mockImplementation((id: string) => Promise.resolve(detail(id, [{ User: "hi" }])));
  mocks.unsubscribeThread.mockReset().mockResolvedValue(null);
  mocks.triageThread.mockReset().mockResolvedValue(null);
  localStorage.clear();
  clearCachedThreads();
  resetSelectionRestore();
  useSelection.setState({ threadId: null });
  useAppStore.setState({
    status: "open",
    welcome: null,
    projects: [],
    threads: {},
    threadHosts: {},
    harnesses: [],
    usage: [],
    settings: null,
    details: {},
    openThreads: [],
  });
});

/** Lets the fetch and release promises the selection kicks off run to completion. */
function settle(): Promise<void> {
  return new Promise((done) => setTimeout(done, 0));
}

describe("selection", () => {
  it("parks the previous thread warm when the selection moves", async () => {
    useSelection.getState().select("t1");
    await settle();
    useSelection.getState().select("t2");
    await settle();

    expect(mocks.unsubscribeThread).not.toHaveBeenCalled();
    expect(useAppStore.getState().openThreads).toEqual(["t1", "t2"]);
    expect(useAppStore.getState().details.t1).toBeDefined();
    expect(useAppStore.getState().details.t2).toBeDefined();
  });

  it("parks the thread when nothing is selected, keeping it warm for an instant return", async () => {
    useSelection.getState().select("t1");
    await settle();
    useSelection.getState().select(null);
    await settle();

    expect(mocks.unsubscribeThread).not.toHaveBeenCalled();
    expect(useAppStore.getState().openThreads).toEqual(["t1"]);
    expect(useAppStore.getState().details.t1).toBeDefined();

    // Straight back to it: no refetch, no unsubscribe, the live details are still there.
    useSelection.getState().select("t1");
    await settle();
    expect(mocks.getThread).toHaveBeenCalledTimes(1);
    expect(mocks.unsubscribeThread).not.toHaveBeenCalled();
    expect(useAppStore.getState().details.t1?.entries).toEqual([{ User: "hi" }]);
  });

  it("switches A -> B -> A with no unsubscribe and no blocking refetch", async () => {
    useSelection.getState().select("t1");
    await settle();
    useSelection.getState().select("t2");
    await settle();
    const liveT1 = useAppStore.getState().details.t1;

    useSelection.getState().select("t1");
    await settle();

    expect(mocks.unsubscribeThread).not.toHaveBeenCalled();
    // t1 was already live: coming back to it fetches nothing and wipes nothing.
    expect(mocks.getThread.mock.calls.map((call) => call[0])).toEqual(["t1", "t2"]);
    expect(useAppStore.getState().details.t1).toBe(liveT1);
    expect(useSelection.getState().threadId).toBe("t1");
  });

  it("evicts the least-recently-parked thread past the warm limit", async () => {
    for (const id of ["t1", "t2", "t3", "t4", "t5", "t6"]) {
      useSelection.getState().select(id);
      await settle();
    }

    expect(mocks.unsubscribeThread.mock.calls).toEqual([["t1"]]);
    expect(useAppStore.getState().openThreads).toEqual(["t2", "t3", "t4", "t5", "t6"]);
    expect(useAppStore.getState().details.t1).toBeUndefined();
    expect(useAppStore.getState().details.t6).toBeDefined();
  });

  it("evicts by touch recency: returning to a thread protects it", async () => {
    for (const id of ["t1", "t2", "t3", "t4", "t5"]) {
      useSelection.getState().select(id);
      await settle();
    }
    // Back to t1: already live, so no fetch, and t1 becomes the most recently used.
    useSelection.getState().select("t1");
    await settle();
    expect(mocks.getThread).toHaveBeenCalledTimes(5);
    expect(mocks.unsubscribeThread).not.toHaveBeenCalled();

    useSelection.getState().select("t6");
    await settle();
    expect(mocks.unsubscribeThread.mock.calls).toEqual([["t2"]]);
    expect(useAppStore.getState().openThreads).toEqual(["t1", "t3", "t4", "t5", "t6"]);
  });

  it("skips redundant read triage when re-selecting an already-read thread", async () => {
    useSelection.getState().select("t1");
    await settle();
    useSelection.getState().select("t1");
    await settle();

    expect(mocks.triageThread.mock.calls).toEqual([
      ["t1", "read"],
    ]);
    expect(mocks.getThread).toHaveBeenCalledTimes(1);
    expect(mocks.unsubscribeThread).not.toHaveBeenCalled();
  });

  it("says when a session was opened on a reply nobody had read, and when the reader comes back to it", async () => {
    const thread = (over: object) => ({ ...detail("t1", []).summary, lastActivity: 5, lastVisitedAt: 5, ...over });
    const seed = (over: object) => useAppStore.setState({ threads: { t1: thread(over) } });
    const opened = (over: object, returning = false) => {
      seed(over);
      useSelection.getState().select("t1", returning);
      return useSelection.getState().unreadReply;
    };
    expect(opened({ lastVisitedAt: 1 })).not.toBeNull();
    useSelection.getState().select(null);
    expect(useSelection.getState().unreadReply).toBeNull();
    expect(opened({})).toBeNull();
    useSelection.getState().select(null);
    // One at work or waiting is read from where it is now.
    for (const status of ["working", "needsYou", "failed"]) {
      expect(opened({ status, lastVisitedAt: 1 })).toBeNull();
      useSelection.getState().select(null);
    }

    // Already on screen: its row changes nothing, coming back to it does, each time.
    opened({});
    expect(opened({ lastVisitedAt: 1 })).toBeNull();
    const first = opened({ lastVisitedAt: 1 }, true);
    expect(first).not.toBeNull();
    expect(opened({ lastVisitedAt: 1 })).toBe(first);
    expect(opened({ lastVisitedAt: 1 }, true)).not.toBe(first);
    await settle();
  });

  it("remembers the last opened session and restores it once loaded", async () => {
    useSelection.getState().select("t1");
    await settle();

    // Simulate a fresh startup before the host welcome populates threads.
    useSelection.setState({ threadId: null });
    useAppStore.setState({ threads: {}, details: {}, openThreads: [] });
    resetSelectionRestore();
    tryRestoreSelection();
    expect(useSelection.getState().threadId).toBeNull();

    useAppStore.setState({ threads: { t1: detail("t1", []).summary } });
    tryRestoreSelection();
    await settle();
    expect(useSelection.getState().threadId).toBe("t1");
  });

  it("does not override an explicit selection to Home before startup restore completes", async () => {
    useSelection.getState().select("t1");
    await settle();

    useSelection.setState({ threadId: null });
    resetSelectionRestore();
    useSelection.getState().select(null);

    useAppStore.setState({ threads: { t1: detail("t1", []).summary } });
    tryRestoreSelection();
    expect(useSelection.getState().threadId).toBeNull();
  });

  it("never selects a remembered or linked session the host does not list", async () => {
    localStorage.setItem("m4code.selection.threadId", "gone");
    useAppStore.setState({ threads: { t1: detail("t1", []).summary } });
    resetSelectionRestore();
    tryRestoreSelection();
    expect(useSelection.getState().threadId).toBeNull();

    resetSelectionRestore();
    restoreToThread("also-gone");
    tryRestoreSelection();
    expect(useSelection.getState().threadId).toBeNull();
    await settle();
    expect(mocks.getThread).not.toHaveBeenCalled();
  });

  it("forgets the remembered session when Home is selected", async () => {
    useSelection.getState().select("t1");
    await settle();
    expect(localStorage.getItem("m4code.selection.threadId")).toBe("t1");

    useSelection.getState().select(null);
    expect(localStorage.getItem("m4code.selection.threadId")).toBeNull();
  });

  it("opens a phone on its list, reopening only the session a launch named", async () => {
    useSelection.getState().select("t1");
    await settle();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 767px)", media: query }));
    try {
      useSelection.setState({ threadId: null });
      useAppStore.setState({ threads: { t1: detail("t1", []).summary, t2: detail("t2", []).summary } });
      resetSelectionRestore();
      tryRestoreSelection();
      expect(useSelection.getState().threadId).toBeNull();

      resetSelectionRestore();
      restoreToThread("t2");
      tryRestoreSelection();
      await settle();
      expect(useSelection.getState().threadId).toBe("t2");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("waits for the host a launch named before restoring its session", async () => {
    resetSelectionRestore();
    restoreToThread("t1", "host-b");
    // Another host lists a session with the same id first: not the one the notice named.
    useAppStore.setState({ threads: { t1: detail("t1", []).summary }, threadHosts: { t1: "host-a" } });
    tryRestoreSelection();
    expect(useSelection.getState().threadId).toBeNull();

    // The named host lists it: the restore goes through and routes to that host.
    useAppStore.setState({ threadHosts: { t1: "host-b" } });
    tryRestoreSelection();
    await settle();
    expect(useSelection.getState().threadId).toBe("t1");
    expect(useAppStore.getState().activeSessionHostId).toBe("host-b");
  });

  it("restores a launched session from any host when the launch named none", async () => {
    resetSelectionRestore();
    restoreToThread("t1");
    useAppStore.setState({ threads: { t1: detail("t1", []).summary }, threadHosts: { t1: "host-a" } });
    tryRestoreSelection();
    await settle();
    expect(useSelection.getState().threadId).toBe("t1");
  });

  it("rolls back an optimistic read when the host rejects it, so selecting again retries", async () => {
    const thread = { ...detail("t1", []).summary, lastActivity: 10, lastVisitedAt: 1 };
    useAppStore.setState({
      threads: { t1: thread },
      details: { t1: { entries: [], state: state() } },
      openThreads: ["t1"],
    });
    mocks.triageThread.mockRejectedValueOnce(new Error("offline"));

    useSelection.getState().select("t1");
    expect(useAppStore.getState().threads.t1?.lastVisitedAt).toBeGreaterThanOrEqual(10);
    await settle();

    expect(useAppStore.getState().threads.t1?.lastVisitedAt).toBe(1);
    expect(mocks.triageThread).toHaveBeenCalledTimes(1);

    useSelection.getState().select("t1");
    expect(mocks.triageThread).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().threads.t1?.lastVisitedAt).toBeGreaterThanOrEqual(10);
  });
});
