import { describe, expect, it } from "vitest";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { recentThreads, relativeTime } from "./home.logic";

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "t1",
    projectId: "p1",
    cwd: "/work/one",
    title: "A session",
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: 0,
    lastActivity: 0,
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
    ...overrides,
  };
}

describe("recentThreads", () => {
  it("lists the newest sessions first", () => {
    const threads = [
      thread({ id: "old", lastActivity: 10 }),
      thread({ id: "new", lastActivity: 300 }),
      thread({ id: "mid", lastActivity: 100 }),
    ];
    expect(recentThreads(threads).map((item) => item.id)).toEqual(["new", "mid", "old"]);
  });

  it("leaves out child sessions, side chats and archived sessions", () => {
    const threads = [
      thread({ id: "keep", lastActivity: 300 }),
      thread({ id: "child", lastActivity: 200, parentId: "keep" }),
      thread({ id: "side", lastActivity: 150, side: true }),
      thread({ id: "archived", lastActivity: 100, archivedAt: 5 }),
    ];
    expect(recentThreads(threads).map((item) => item.id)).toEqual(["keep"]);
  });

  it("stops at five by default", () => {
    const threads = Array.from({ length: 8 }, (_, index) =>
      thread({ id: `t${index}`, lastActivity: index }),
    );
    expect(recentThreads(threads)).toHaveLength(5);
    expect(recentThreads(threads)[0].id).toBe("t7");
    expect(recentThreads(threads, 2)).toHaveLength(2);
  });
});

describe("relativeTime", () => {
  const now = Date.UTC(2024, 4, 20, 12, 0, 0);

  it("reads the last minute as just now", () => {
    expect(relativeTime(now - 5_000, now)).toBe("just now");
    expect(relativeTime(now + 5_000, now)).toBe("just now");
  });

  it("counts minutes, hours and days", () => {
    expect(relativeTime(now - 12 * 60_000, now)).toBe("12m");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3h");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2d");
  });

  it("names the date for anything older than a week", () => {
    expect(relativeTime(Date.UTC(2024, 2, 4, 9), now)).toBe("Mar 4");
  });
});
