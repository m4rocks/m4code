import { describe, expect, it } from "vitest";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import {
  childThreads,
  harnessLabel,
  defaultHandoffTarget,
  handoffTarget,
  limitKind,
  limitKindHint,
  limitKindLabel,
  LIMIT_KINDS,
  toPolicy,
} from "./session.logic";

function info(overrides: Partial<HarnessInfo> = {}): HarnessInfo {
  return {
    harness: "claude",
    name: "Claude Code",
    enabled: true,
    problem: null,
    models: [],
    efforts: [],
    permissions: [],
    capabilities: [],
    ...overrides,
  };
}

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

describe("harnessLabel", () => {
  it("writes each harness the way it writes itself", () => {
    expect(harnessLabel("claude")).toBe("Claude Code");
    expect(harnessLabel("opencode")).toBe("OpenCode");
  });
});

describe("limit kinds", () => {
  it("reads a policy's kind", () => {
    expect(limitKind({ kind: "pause" })).toBe("pause");
    expect(limitKind({ kind: "autoResume" })).toBe("autoResume");
    expect(limitKind({ kind: "handoff", harness: "codex", model: "gpt-5" })).toBe("handoff");
  });

  it("labels and explains every kind", () => {
    for (const kind of LIMIT_KINDS) {
      expect(limitKindLabel(kind).length).toBeGreaterThan(0);
      expect(limitKindHint(kind).length).toBeGreaterThan(0);
    }
    expect(limitKindLabel("handoff")).toBe("Hand off");
  });
});

describe("toPolicy", () => {
  const target = { harness: "codex" as const, model: "gpt-5" };

  it("builds the two policies that stay put", () => {
    expect(toPolicy("pause", target)).toEqual({ kind: "pause" });
    expect(toPolicy("autoResume", target)).toEqual({ kind: "autoResume" });
  });

  it("builds a handoff from its target", () => {
    expect(toPolicy("handoff", target)).toEqual({ kind: "handoff", harness: "codex", model: "gpt-5" });
    expect(toPolicy("handoff", { harness: "codex", model: null })).toEqual({
      kind: "handoff",
      harness: "codex",
      model: null,
    });
  });

  it("cannot hand off without a harness", () => {
    expect(toPolicy("handoff", null)).toBeNull();
  });
});

describe("handoffTarget", () => {
  it("is the harness and model of a handoff policy", () => {
    const policy: LimitPolicy = { kind: "handoff", harness: "opencode", model: null };
    expect(handoffTarget(policy)).toEqual({ harness: "opencode", model: null });
  });

  it("is null for the policies that stay on the same harness", () => {
    expect(handoffTarget({ kind: "pause" })).toBeNull();
    expect(handoffTarget({ kind: "autoResume" })).toBeNull();
  });
});

describe("defaultHandoffTarget", () => {
  it("picks the first harness that can run", () => {
    const target = defaultHandoffTarget([
      info({ harness: "claude", problem: "no sign-in" }),
      info({ harness: "codex" }),
      info({ harness: "opencode" }),
    ]);
    expect(target).toEqual({ harness: "codex", model: null });
  });

  it("keeps an enabled harness whose problem is only a warning", () => {
    expect(defaultHandoffTarget([info({ harness: "antigravity", problem: null })])).toEqual({
      harness: "antigravity",
      model: null,
    });
  });

  it("falls back to an enabled harness that has a problem", () => {
    expect(defaultHandoffTarget([info({ harness: "claude", problem: "no sign-in" })])).toEqual({
      harness: "claude",
      model: null,
    });
  });

  it("has nothing to offer with no harnesses", () => {
    expect(defaultHandoffTarget([])).toBeNull();
  });
});

describe("childThreads", () => {
  const threads = {
    a: thread({ id: "a", parentId: "root", createdAt: 20 }),
    b: thread({ id: "b", parentId: "root", createdAt: 10 }),
    c: thread({ id: "c", parentId: null, createdAt: 5 }),
    d: thread({ id: "d", parentId: "root", createdAt: 10 }),
  };

  it("lists a parent's sessions oldest first", () => {
    expect(childThreads(threads, "root").map((child) => child.id)).toEqual(["b", "d", "a"]);
  });

  it("has none for a leaf", () => {
    expect(childThreads(threads, "a")).toEqual([]);
  });
});
