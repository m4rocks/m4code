import { describe, expect, it } from "vitest";

import type { Entry } from "@/protocol/Entry";
import type { Project } from "@/protocol/Project";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { Welcome } from "@/protocol/Welcome";

import { createAppStore, placeEntry } from "./store";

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
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    limitPolicy: { kind: "pause" },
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
    configErrors: [],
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
      protocolVersion: 1,
      version: "1.0.0",
      capabilities: [],
      pairingOpen: false,
    },
    home: "/home/me",
    projects: [project],
    threads: [thread()],
    harnesses: [],
    usage: [],
    settings: null,
    seq: 4,
  };
}

const user: Entry = { User: "hello" };
const agent: Entry = { Agent: "hi" };

describe("workspace store", () => {
  it("applies host.hello in one go", () => {
    const store = createAppStore();
    store.getState().applyWelcome(welcome());
    const state = store.getState();
    expect(state.welcome?.home).toBe("/home/me");
    expect(state.projects).toHaveLength(1);
    expect(state.threads.t1?.title).toBe("Thread one");
  });

  it("appends an entry when the index is the length", () => {
    const store = createAppStore();
    store.getState().applyEvent({ type: "entry", threadId: "t1", index: 0, entry: user });
    store.getState().applyEvent({ type: "entry", threadId: "t1", index: 1, entry: agent });
    expect(store.getState().details.t1?.entries).toEqual([user, agent]);
  });

  it("replaces an entry when the index is inside", () => {
    const store = createAppStore();
    store.getState().applyEvent({ type: "entry", threadId: "t1", index: 0, entry: user });
    store.getState().applyEvent({ type: "entry", threadId: "t1", index: 1, entry: agent });
    const updated: Entry = { Agent: "hi again" };
    store.getState().applyEvent({ type: "entry", threadId: "t1", index: 1, entry: updated });
    expect(store.getState().details.t1?.entries).toEqual([user, updated]);
  });

  it("leaves the conversation alone when an entry index skips past the end", () => {
    const store = createAppStore();
    store.getState().applyEvent({ type: "entry", threadId: "t1", index: 0, entry: user });
    store.getState().applyEvent({ type: "entry", threadId: "t1", index: 4, entry: agent });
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
      store.getState().applyEvent({ type: "entry", threadId: "t1", index, entry });
    }
    store.getState().applyEvent({ type: "truncate", threadId: "t1", len: 2 });
    expect(store.getState().details.t1?.entries).toEqual([user, agent]);
  });

  it("replaces the session state", () => {
    const store = createAppStore();
    const next = state();
    next.mode = "plan";
    store.getState().applyEvent({ type: "state", threadId: "t1", state: next });
    expect(store.getState().details.t1?.state?.mode).toBe("plan");
  });

  it("upserts and removes thread summaries", () => {
    const store = createAppStore();
    store.getState().applyEvent({ type: "thread", seq: 1, thread: thread() });
    store.getState().applyEvent({ type: "thread", seq: 2, thread: thread({ title: "Renamed" }) });
    expect(store.getState().threads.t1?.title).toBe("Renamed");
    store.getState().applyEvent({ type: "threadRemoved", seq: 3, id: "t1" });
    expect(store.getState().threads.t1).toBeUndefined();
  });

  it("replaces the workspace lists", () => {
    const store = createAppStore();
    store.getState().applyEvent({ type: "projects", seq: 1, projects: [project] });
    store.getState().applyEvent({ type: "usage", windows: [] });
    store.getState().applyEvent({ type: "settings", settings: { theme: "dark" } });
    expect(store.getState().projects).toEqual([project]);
    expect(store.getState().settings).toEqual({ theme: "dark" });
  });
});
