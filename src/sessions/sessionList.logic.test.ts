import { describe, expect, it } from "vite-plus/test";

import {
  activeSubagentParents,
  placeName,
  sessionStatus,
  showsUnreadDot,
  type SessionThread,
} from "./sessionList.logic";

const NOW = 1_700_000_000_000;

function thread(id: string, overrides: Partial<SessionThread> = {}): SessionThread {
  return {
    id,
    projectId: null,
    cwd: "/work/app",
    title: id,
    harness: "claude",
    status: "idle",
    statusReason: null,
    createdAt: NOW - 60_000,
    lastActivity: NOW - 10_000,
    lastVisitedAt: NOW,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    position: null,
    ...overrides,
  };
}

function byId(...list: SessionThread[]): Record<string, SessionThread> {
  return Object.fromEntries(list.map((entry) => [entry.id, entry]));
}

describe("activeSubagentParents", () => {
  it("collects every ancestor of an open non-side active subagent", () => {
    const root = thread("root");
    const child = thread("child", { parentId: "root", status: "idle" });
    const grandchild = thread("grandchild", { parentId: "child", status: "working" });
    const parents = activeSubagentParents(byId(root, child, grandchild));

    expect([...parents].sort()).toEqual(["child", "root"]);
  });

  it("ignores inactive, closed and side branches", () => {
    const root = thread("root");
    const closed = thread("closed", { parentId: "root", closedAt: NOW, status: "idle" });
    const side = thread("side", { parentId: "root", side: true, status: "idle" });
    const threads = byId(
      root,
      thread("idle", { parentId: "root", status: "idle" }),
      closed,
      side,
      thread("under-closed", { parentId: "closed", status: "working" }),
      thread("under-side", { parentId: "side", status: "working" }),
    );

    expect(activeSubagentParents(threads).size).toBe(0);
  });

  it("stops at a missing ancestor and guards cycles", () => {
    const orphan = thread("orphan", { parentId: "missing", status: "working" });
    expect(activeSubagentParents(byId(orphan)).size).toBe(0);

    const a = thread("a", { status: "idle" });
    const b = thread("b", { parentId: "a", status: "idle" });
    const loopA = { ...a, parentId: "b" };
    const active = thread("active", { parentId: "b", status: "working" });
    expect([...activeSubagentParents(byId(loopA, b, active))].sort()).toEqual(["a", "b"]);
  });
});

describe("sessionStatus", () => {
  it("reads working and starting as working on its own", () => {
    expect(sessionStatus(thread("done", { status: "working" }))).toBe("working");
    expect(sessionStatus(thread("starting", { status: "starting" }))).toBe("working");
    expect(sessionStatus(thread("waiting", { status: "needsYou" }))).toBe("needsYou");
    expect(sessionStatus(thread("failed", { status: "failed" }))).toBe("failed");
    expect(sessionStatus(thread("limited", { status: "limited" }))).toBe("limited");
    expect(sessionStatus(thread("idle", { status: "idle" }))).toBe("idle");
    expect(sessionStatus(thread("stopped", { status: "stopped" }))).toBe("stopped");
  });

  it("shows a resting parent as working while a direct subagent works or starts", () => {
    const parent = thread("parent", { status: "idle" });
    expect(sessionStatus(parent, byId(parent, thread("child", { parentId: "parent", status: "working" })))).toBe(
      "working",
    );

    const stoppedParent = thread("parent", { status: "stopped" });
    expect(
      sessionStatus(stoppedParent, byId(stoppedParent, thread("child", { parentId: "parent", status: "starting" }))),
    ).toBe("working");
  });

  it("follows nested descendants up to the top-level parent", () => {
    const root = thread("root", { status: "stopped" });
    const child = thread("child", { parentId: "root", status: "idle" });
    const grandchild = thread("grandchild", { parentId: "child", status: "working" });
    const threads = byId(root, child, grandchild);

    expect(sessionStatus(root, threads)).toBe("working");
    expect(sessionStatus(child, threads)).toBe("working");
  });

  it("counts a subagent waiting for the user as active, like the timeline does", () => {
    const parent = thread("parent");
    expect(
      sessionStatus(parent, byId(parent, thread("child", { parentId: "parent", status: "needsYou" }))),
    ).toBe("working");
  });

  it("keeps a parent's own attention state ahead of its working subagents", () => {
    const threads = (status: SessionThread["status"]) =>
      byId(thread("parent", { status }), thread("child", { parentId: "parent", status: "working" }));

    expect(sessionStatus(thread("parent", { status: "needsYou" }), threads("needsYou"))).toBe("needsYou");
    expect(sessionStatus(thread("parent", { status: "failed" }), threads("failed"))).toBe("failed");
    expect(sessionStatus(thread("parent", { status: "limited" }), threads("limited"))).toBe("limited");
  });

  it("ignores side chats and their descendants", () => {
    const parent = thread("parent");
    const side = thread("side", { parentId: "parent", side: true, status: "working" });
    const underSide = thread("under-side", { parentId: "side", status: "working" });

    expect(sessionStatus(parent, byId(parent, side))).toBe("idle");
    expect(sessionStatus(parent, byId(parent, side, underSide))).toBe("idle");
  });

  it("ignores closed subagents and everything below them", () => {
    const parent = thread("parent");
    const closed = thread("closed", { parentId: "parent", closedAt: NOW, status: "working" });
    const belowClosed = thread("below", { parentId: "closed", status: "working" });

    expect(sessionStatus(parent, byId(parent, closed))).toBe("idle");
    expect(sessionStatus(parent, byId(parent, closed, belowClosed))).toBe("idle");
  });

  it("does not mark a closed parent as working", () => {
    const parent = thread("parent", { closedAt: NOW, status: "stopped" });
    expect(sessionStatus(parent, byId(parent, thread("child", { parentId: "parent", status: "working" })))).toBe(
      "stopped",
    );
  });

  it("keeps the parent's own status when subagents are idle, stopped, failed or limited", () => {
    const parent = thread("parent", { status: "idle" });
    for (const status of ["idle", "stopped", "failed", "limited"] as const) {
      expect(sessionStatus(parent, byId(parent, thread("child", { parentId: "parent", status })))).toBe("idle");
    }

    const stoppedParent = thread("stopped-parent", { status: "stopped" });
    expect(
      sessionStatus(stoppedParent, byId(stoppedParent, thread("child", { parentId: "stopped-parent", status: "idle" }))),
    ).toBe("stopped");
  });

  it("ignores unrelated sessions and nested cycles", () => {
    const parent = thread("parent");
    const other = thread("other", { parentId: "elsewhere", status: "working" });
    expect(sessionStatus(parent, byId(parent, other))).toBe("idle");

    const a = thread("a", { status: "idle" });
    const b = thread("b", { parentId: "a", status: "idle" });
    const loop = { ...a, parentId: "b" };
    expect(sessionStatus(a, byId(loop, b))).toBe("idle");
  });

  it("accepts a precomputed active-subagent parent set", () => {
    const parent = thread("parent");
    const active = activeSubagentParents(byId(parent, thread("child", { parentId: "parent", status: "working" })));

    expect(sessionStatus(parent, active)).toBe("working");
    expect(sessionStatus(thread("other"), active)).toBe("idle");
    expect(sessionStatus(thread("closed", { closedAt: NOW, status: "stopped" }), new Set(["closed"]))).toBe("stopped");
  });

  it("suppresses the unread dot while a subagent keeps the session at work", () => {
    const parent = thread("parent", { status: "idle", lastActivity: NOW, lastVisitedAt: NOW - 60_000 });
    const active = byId(parent, thread("child", { parentId: "parent", status: "working" }));

    expect(showsUnreadDot(parent, NOW, sessionStatus(parent, active))).toBe(false);
    expect(showsUnreadDot(parent, NOW, sessionStatus(parent, byId(parent)))).toBe(true);
  });
});

describe("where a session works", () => {
  it("is its project, else nothing but the folder's name, unless it has no project", () => {
    expect(placeName(thread("a", { projectId: "p" }), "One")).toBe("One");
    expect(placeName(thread("a", { projectId: "p" }), undefined)).toBe("app");
    expect(placeName(thread("a"), undefined)).toBe("No project");
  });
});
