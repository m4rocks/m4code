import { describe, expect, it } from "vitest";

import type { Project } from "@/protocol/Project";

import {
  buildSessionList,
  byPinnedThenActivity,
  isUnread,
  lastPathSegment,
  relativeTime,
  sessionGroupDot,
  sessionPlacement,
  sessionStatus,
  showsUnreadDot,
  snoozePresets,
  snoozeWakeLabel,
  stepSessionId,
  threadRowIds,
  wakeTimeLabel,
  type SessionRow,
  type SessionThread,
} from "./sessionList.logic";

const NOW = new Date(2024, 2, 6, 10, 0, 0).getTime(); // A Wednesday, 10:00 local.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function thread(overrides: Partial<SessionThread> = {}): SessionThread {
  return {
    id: "t1",
    projectId: "p1",
    cwd: "/work/app",
    title: "Session one",
    harness: "claude",
    status: "idle",
    createdAt: NOW - HOUR,
    lastActivity: NOW - MINUTE,
    lastVisitedAt: NOW,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    ...overrides,
  };
}

function project(id: string, name: string, path = `/work/${name}`): Project {
  return { id, name, path, branch: null, remote: null, trusted: true, addedAt: 1 };
}

const projects = [project("p1", "app"), project("p2", "docs")];

function threadRows(rows: readonly SessionRow[]): Extract<SessionRow, { kind: "thread" }>[] {
  return rows.filter((row): row is Extract<SessionRow, { kind: "thread" }> => row.kind === "thread");
}

describe("session placement", () => {
  it("keeps working, waiting, idle, failed and closed sessions in the list", () => {
    const statuses = ["working", "needsYou", "idle", "failed", "limited", "closed", "starting"] as const;
    for (const status of statuses) {
      expect(sessionPlacement(thread({ status }), NOW)).toBe("inbox");
    }
  });

  it("tucks snoozed and archived sessions away, and hides side chats altogether", () => {
    expect(sessionPlacement(thread({ snoozedUntil: NOW + HOUR }), NOW)).toBe("snoozed");
    expect(sessionPlacement(thread({ archivedAt: NOW - DAY }), NOW)).toBe("archived");
    expect(sessionPlacement(thread({ side: true }), NOW)).toBe("hidden");
  });

  it("returns a session to the list once its snooze runs out", () => {
    expect(sessionPlacement(thread({ snoozedUntil: NOW }), NOW)).toBe("inbox");
    expect(sessionPlacement(thread({ snoozedUntil: NOW - 1 }), NOW)).toBe("inbox");
  });

  it("lets an archived snoozed session stay archived", () => {
    expect(sessionPlacement(thread({ archivedAt: NOW, snoozedUntil: NOW + HOUR }), NOW)).toBe("archived");
  });
});

describe("session status", () => {
  it("reads starting as working, so both spin", () => {
    expect(sessionStatus(thread({ status: "starting" }))).toBe("working");
    expect(sessionStatus(thread({ status: "needsYou" }))).toBe("needsYou");
  });

  it("marks a session unread when it moved after the last visit", () => {
    expect(isUnread(thread({ lastActivity: NOW, lastVisitedAt: NOW - MINUTE }))).toBe(true);
    expect(isUnread(thread({ lastActivity: NOW - MINUTE, lastVisitedAt: NOW }))).toBe(false);
    expect(isUnread(thread({ lastVisitedAt: null }))).toBe(true);
  });

  it("keeps the unread dot for settled sessions only", () => {
    expect(showsUnreadDot(thread({ status: "idle", lastVisitedAt: null }), NOW)).toBe(true);
    expect(showsUnreadDot(thread({ status: "closed", lastVisitedAt: null }), NOW)).toBe(true);
    expect(showsUnreadDot(thread({ status: "working", lastVisitedAt: null }), NOW)).toBe(false);
    expect(showsUnreadDot(thread({ status: "needsYou", lastVisitedAt: null }), NOW)).toBe(false);
    expect(
      showsUnreadDot(thread({ status: "idle", lastVisitedAt: null, snoozedUntil: NOW + HOUR }), NOW),
    ).toBe(false);
  });

  it("gives a closed project the dot of its most urgent session", () => {
    expect(sessionGroupDot([thread({ status: "needsYou" }), thread({ status: "failed" })], NOW)).toBe("attention");
    expect(sessionGroupDot([thread({ status: "limited" })], NOW)).toBe("attention");
    expect(sessionGroupDot([thread({ status: "failed" })], NOW)).toBe("failed");
    expect(sessionGroupDot([thread({ status: "idle", lastVisitedAt: null })], NOW)).toBe("unread");
    expect(sessionGroupDot([thread({ status: "working", lastVisitedAt: null })], NOW)).toBe("working");
    expect(sessionGroupDot([thread({ status: "idle", lastVisitedAt: NOW })], NOW)).toBeNull();
    expect(sessionGroupDot([], NOW)).toBeNull();
  });
});

describe("grouping and sorting", () => {
  it("groups sessions under their project, newest project first", () => {
    const rows = buildSessionList(
      [
        thread({ id: "a", projectId: "p1", lastActivity: NOW - 2 * HOUR }),
        thread({ id: "b", projectId: "p2", lastActivity: NOW - MINUTE }),
      ],
      NOW,
      { projects },
    );
    const headings = rows.filter((row) => row.kind === "project").map((row) => row.name);
    expect(headings).toEqual(["docs", "app"]);
  });

  it("keeps a project with no sessions so a session can start there", () => {
    const rows = buildSessionList([], NOW, { projects });
    expect(rows.filter((row) => row.kind === "project").map((row) => row.name)).toEqual(["app", "docs"]);
  });

  it("puts sessions with no project under their folder, beside the projects", () => {
    const rows = buildSessionList([thread({ projectId: null, cwd: "/scratch/notes" })], NOW, { projects });
    const headings = rows.filter((row) => row.kind === "project").map((row) => row.name);
    expect(headings).toEqual(["notes", "app", "docs"]);
    expect(rows.filter((row) => row.kind === "project").map((row) => row.projectId)).toEqual([null, "p1", "p2"]);
  });

  it("puts pinned sessions first, then the newest activity", () => {
    const rows = buildSessionList(
      [
        thread({ id: "old", lastActivity: NOW - 5 * HOUR }),
        thread({ id: "new", lastActivity: NOW - MINUTE }),
        thread({ id: "pinned", lastActivity: NOW - 9 * HOUR, pinnedAt: NOW - DAY }),
      ],
      NOW,
      { projects: [project("p1", "app")] },
    );
    expect(threadRowIds(rows)).toEqual(["pinned", "new", "old"]);
  });

  it("tucks snoozed and archived sessions into collapsed shelves", () => {
    const rows = buildSessionList(
      [
        thread({ id: "live" }),
        thread({ id: "later", snoozedUntil: NOW + 2 * HOUR }),
        thread({ id: "gone", archivedAt: NOW - DAY }),
      ],
      NOW,
      { projects: [project("p1", "app")] },
    );
    expect(threadRowIds(rows)).toEqual(["live"]);
    const shelves = rows.filter((row) => row.kind === "shelf");
    expect(shelves).toEqual([
      { kind: "shelf", shelf: "snoozed", count: 1, expanded: false },
      { kind: "shelf", shelf: "archived", count: 1, expanded: false },
    ]);
  });

  it("lists a shelf's sessions when it is open, soonest to wake first", () => {
    const rows = buildSessionList(
      [
        thread({ id: "soon", snoozedUntil: NOW + HOUR }),
        thread({ id: "late", snoozedUntil: NOW + DAY }),
      ],
      NOW,
      { projects: [], shelves: { snoozed: true, archived: false } },
    );
    expect(threadRowIds(rows)).toEqual(["soon", "late"]);
  });

  it("leaves out a shelf that holds nothing", () => {
    const rows = buildSessionList([thread({ id: "live" })], NOW, { projects: [project("p1", "app")] });
    expect(rows.some((row) => row.kind === "shelf")).toBe(false);
  });
});

describe("child sessions", () => {
  const parent = thread({ id: "parent", createdAt: NOW - DAY, lastActivity: NOW - MINUTE });
  const child = thread({ id: "child", parentId: "parent", createdAt: NOW - HOUR, lastActivity: NOW - 2 * MINUTE });

  it("nests a child under its parent, closed while the parent has settled", () => {
    const rows = buildSessionList([{ ...parent, settledAt: NOW - HOUR }, child], NOW, {
      projects: [project("p1", "app")],
    });
    expect(threadRowIds(rows)).toEqual(["parent"]);

    const [row] = threadRows(rows);
    expect(row?.childCount).toBe(1);
    expect(row?.childrenOpen).toBe(false);
  });

  it("shows the children of a working parent", () => {
    const rows = buildSessionList([{ ...parent, settledAt: null, status: "working" }, child], NOW, {
      projects: [project("p1", "app")],
    });
    expect(threadRows(rows).map((row) => [row.thread.id, row.depth, row.childrenOpen])).toEqual([
      ["parent", 0, true],
      ["child", 1, false],
    ]);
  });

  it("follows a settled parent that the user reopens", () => {
    const rows = buildSessionList([{ ...parent, settledAt: NOW - DAY }, child], NOW, {
      projects: [project("p1", "app")],
      childrenOpen: { parent: true },
    });
    expect(threadRowIds(rows)).toEqual(["parent", "child"]);
  });

  it("folds a child away with the archived parent it belongs to", () => {
    const rows = buildSessionList([{ ...parent, archivedAt: NOW - DAY }, child], NOW, {
      projects: [project("p1", "app")],
      childrenOpen: { parent: true },
    });
    expect(threadRowIds(rows)).toEqual([]);
  });

  it("stands a child on its own when its parent is gone", () => {
    const rows = buildSessionList([child], NOW, { projects: [] });
    expect(threadRows(rows).map((row) => [row.thread.id, row.depth])).toEqual([["child", 0]]);
  });
});

describe("collapsing and searching", () => {
  it("hides the sessions of a closed project and counts them", () => {
    const rows = buildSessionList([thread({ id: "a" }), thread({ id: "b", lastActivity: NOW - HOUR })], NOW, {
      projects: [project("p1", "app")],
      collapsed: { "project:p1": true },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "project", collapsed: true, count: 2, dot: null });
  });

  it("filters by title and ignores case", () => {
    const threads = [
      thread({ id: "match", title: "Refactor the SIDEBAR" }),
      thread({ id: "other", title: "Write the docs" }),
      thread({ id: "kid", parentId: "match", title: "Sidebar subagent" }),
    ];
    const none = buildSessionList(threads, NOW, { projects: [project("p1", "app")], query: " deploy " });
    expect(threadRowIds(none)).toEqual([]);

    const both = buildSessionList(threads, NOW, { projects: [project("p1", "app")], query: " sidebar " });
    expect(threadRows(both).map((row) => [row.thread.id, row.depth])).toEqual([
      ["match", 0],
      ["kid", 1],
    ]);
  });

  it("stands a matching child alone when its parent does not match", () => {
    const rows = buildSessionList(
      [thread({ id: "parent", title: "Refactor the sidebar" }), thread({ id: "kid", parentId: "parent", title: "Subagent" })],
      NOW,
      { projects: [project("p1", "app")], query: " subagent " },
    );
    expect(threadRows(rows).map((row) => [row.thread.id, row.depth])).toEqual([["kid", 0]]);
  });

  it("lists every session flat for stepping, hidden folders included", () => {
    const rows = buildSessionList(
      [thread({ id: "a" }), thread({ id: "kid", parentId: "a" }), thread({ id: "b", projectId: "p2" })],
      NOW,
      { projects, flat: true },
    );
    expect(threadRowIds(rows).sort()).toEqual(["a", "b", "kid"]);
    expect(threadRows(rows).every((row) => row.depth === 0)).toBe(true);
  });
});

describe("stepping the list", () => {
  it("wraps at both ends", () => {
    expect(stepSessionId(["a", "b", "c"], "a", 1)).toBe("b");
    expect(stepSessionId(["a", "b", "c"], "c", 1)).toBe("a");
    expect(stepSessionId(["a", "b", "c"], "a", -1)).toBe("c");
  });

  it("starts at the first row without a selection", () => {
    expect(stepSessionId(["a", "b"], null, 1)).toBe("a");
    expect(stepSessionId(["a", "b"], null, -1)).toBe("b");
    expect(stepSessionId(["a", "b"], "gone", 1)).toBe("a");
    expect(stepSessionId([], "a", 1)).toBeNull();
  });

  it("orders pinned sessions first", () => {
    const pinned = thread({ id: "pinned", pinnedAt: NOW, lastActivity: NOW - DAY });
    const fresh = thread({ id: "fresh", lastActivity: NOW });
    expect([fresh, pinned].sort(byPinnedThenActivity).map((entry) => entry.id)).toEqual(["pinned", "fresh"]);
  });
});

describe("relative time", () => {
  it("counts up from now to days", () => {
    expect(relativeTime(NOW - 1_000, NOW)).toEqual({ value: "now", label: "just now" });
    expect(relativeTime(NOW - 5 * MINUTE, NOW)).toEqual({ value: "5m", label: "5 minutes ago" });
    expect(relativeTime(NOW - 61 * MINUTE, NOW)).toEqual({ value: "1h", label: "1 hour ago" });
    expect(relativeTime(NOW - 3 * DAY, NOW)).toEqual({ value: "3d", label: "3 days ago" });
  });

  it("does not count a future timestamp down", () => {
    expect(relativeTime(NOW + HOUR, NOW).value).toBe("now");
  });

  it("names the last segment of a path", () => {
    expect(lastPathSegment("/work/app")).toBe("app");
    expect(lastPathSegment("/work/app/")).toBe("app");
    expect(lastPathSegment("C:\\work\\app")).toBe("app");
  });
});

describe("snooze", () => {
  it("offers an hour, this evening, tomorrow morning and next week in that order", () => {
    const presets = snoozePresets(NOW);
    expect(presets.map((preset) => preset.label)).toEqual(["In 1 hour", "This evening", "Tomorrow", "Next week"]);
    expect(presets[0]?.until).toBe(NOW + HOUR);
    expect(new Date(presets[1]!.until).getHours()).toBe(18);
    expect(new Date(presets[2]!.until).getHours()).toBe(9);
    expect(new Date(presets[3]!.until).getDay()).toBe(1);
  });

  it("drops this evening once it has passed", () => {
    const evening = new Date(2024, 2, 6, 19, 0, 0).getTime();
    expect(snoozePresets(evening).map((preset) => preset.id)).toEqual(["hour", "tomorrow", "next-week"]);
  });

  it("offers tomorrow instead of a second Monday", () => {
    const sunday = new Date(2024, 2, 10, 10, 0, 0).getTime();
    expect(snoozePresets(sunday).map((preset) => preset.id)).toEqual(["hour", "tonight", "tomorrow"]);
  });

  it("counts the time left on a snoozed session", () => {
    expect(snoozeWakeLabel(NOW + 20 * MINUTE, NOW)).toBe("20m");
    expect(snoozeWakeLabel(NOW + 3 * HOUR, NOW)).toBe("3h");
    expect(snoozeWakeLabel(NOW + 2 * DAY, NOW)).toBe("2d");
    expect(snoozeWakeLabel(NOW, NOW)).toBe("1m");
  });

  it("names the wake time, with its day when it is not today", () => {
    const tomorrow = new Date(2024, 2, 7, 9, 0, 0).getTime();
    expect(wakeTimeLabel(tomorrow, NOW)).toMatch(/\d{1,2}:\d{2}/);
    expect(wakeTimeLabel(tomorrow, NOW)).not.toBe(wakeTimeLabel(new Date(2024, 2, 6, 9, 0, 0).getTime(), NOW));
  });
});
