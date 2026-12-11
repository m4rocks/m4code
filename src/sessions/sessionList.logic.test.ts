import { describe, expect, it } from "vite-plus/test";

import { lastPathSegment } from "@/lib/path";

import {
  buildSessionList,
  byPinnedThenCreated,
  isUnread,
  placementTime,
  relativeTime,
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
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    ...overrides,
  };
}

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
});

describe("sorting", () => {
  it("puts pinned sessions first, then the newest activity", () => {
    const rows = buildSessionList(
      [
        thread({ id: "old", lastActivity: NOW - 5 * HOUR }),
        thread({ id: "new", lastActivity: NOW - MINUTE }),
        thread({ id: "pinned", lastActivity: NOW - 9 * HOUR, pinnedAt: NOW - DAY }),
      ],
      NOW,
    );
    expect(threadRowIds(rows)).toEqual(["pinned", "new", "old"]);
  });

  it("orders pinned sessions among themselves by when they were pinned", () => {
    const rows = buildSessionList(
      [
        thread({ id: "pinned-late", pinnedAt: NOW - HOUR, lastActivity: NOW - DAY }),
        thread({ id: "pinned-early", pinnedAt: NOW - 2 * DAY, lastActivity: NOW - 9 * HOUR }),
      ],
      NOW,
    );
    expect(threadRowIds(rows)).toEqual(["pinned-late", "pinned-early"]);
  });
});

describe("order", () => {
  it("keeps a session's place when it works again", () => {
    const older = thread({ id: "older", createdAt: NOW - DAY, lastActivity: NOW });
    const newer = thread({ id: "newer", createdAt: NOW - HOUR, lastActivity: NOW - HOUR });
    expect(threadRowIds(buildSessionList([older, newer], NOW))).toEqual(["newer", "older"]);
  });
});

describe("shelves", () => {
  it("tucks snoozed and archived sessions into collapsed shelves", () => {
    const rows = buildSessionList(
      [thread({ id: "live" }), thread({ id: "later", snoozedUntil: NOW + 2 * HOUR }), thread({ id: "gone", archivedAt: NOW - DAY })],
      NOW,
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
      [thread({ id: "soon", snoozedUntil: NOW + HOUR }), thread({ id: "late", snoozedUntil: NOW + DAY })],
      NOW,
      { shelves: { done: false, snoozed: true, archived: false } },
    );
    expect(threadRowIds(rows)).toEqual(["soon", "late"]);
  });

  it("places sessions at the latest run-out snooze as it would at the real time", () => {
    const threads = [
      thread({ id: "woke", snoozedUntil: NOW - HOUR }),
      thread({ id: "woke-later", snoozedUntil: NOW - MINUTE }),
      thread({ id: "asleep", snoozedUntil: NOW + HOUR }),
      thread({ id: "live" }),
    ];
    const at = placementTime(threads, NOW);
    expect(at).toBe(NOW - MINUTE);
    expect(buildSessionList(threads, at)).toEqual(buildSessionList(threads, NOW));
    // A tick that wakes nobody keeps the same time, so the list is not rebuilt.
    expect(placementTime(threads, NOW + 30 * MINUTE)).toBe(at);
    expect(placementTime(threads, NOW + 2 * HOUR)).toBe(NOW + HOUR);
  });

  it("leaves out a shelf that holds nothing", () => {
    const rows = buildSessionList([thread({ id: "live" })], NOW);
    expect(rows.some((row) => row.kind === "shelf")).toBe(false);
  });
});

describe("child sessions", () => {
  const parent = thread({ id: "parent", createdAt: NOW - DAY, lastActivity: NOW - MINUTE });
  const child = thread({ id: "child", parentId: "parent", createdAt: NOW - HOUR, lastActivity: NOW - 2 * MINUTE });

  it("moves a done parent onto the Done shelf, its children with it", () => {
    const rows = buildSessionList([{ ...parent, settledAt: NOW - HOUR }, child], NOW);
    expect(threadRowIds(rows)).toEqual([]);
    expect(rows.filter((row) => row.kind === "shelf")).toEqual([{ kind: "shelf", shelf: "done", count: 1, expanded: false }]);

    const open = buildSessionList([{ ...parent, settledAt: NOW - HOUR }, child], NOW, {
      shelves: { done: true, snoozed: false, archived: false },
    });
    expect(threadRowIds(open)).toEqual(["parent"]);
  });

  it("shows the children of a working parent", () => {
    const rows = buildSessionList([{ ...parent, settledAt: null, status: "working" }, child], NOW);
    expect(threadRows(rows).map((row) => [row.thread.id, row.depth, row.childrenOpen])).toEqual([
      ["parent", 0, true],
      ["child", 1, false],
    ]);
  });

  it("keeps a finished subagent under its parent that is still going", () => {
    const rows = buildSessionList([{ ...parent, status: "working" }, { ...child, settledAt: NOW - MINUTE }], NOW);
    expect(threadRowIds(rows)).toEqual(["parent", "child"]);
  });

  it("folds a child away with the archived parent it belongs to", () => {
    const rows = buildSessionList([{ ...parent, archivedAt: NOW - DAY }, child], NOW, {
      childrenOpen: { parent: true },
    });
    expect(threadRowIds(rows)).toEqual([]);
  });

  it("stands a child on its own when its parent is gone", () => {
    const rows = buildSessionList([child], NOW);
    expect(threadRows(rows).map((row) => [row.thread.id, row.depth])).toEqual([["child", 0]]);
  });
});

describe("the flat list", () => {
  it("lists every session at the top level for stepping", () => {
    const rows = buildSessionList(
      [thread({ id: "a" }), thread({ id: "kid", parentId: "a" }), thread({ id: "b", projectId: "p2" })],
      NOW,
      { flat: true },
    );
    expect(threadRowIds(rows).sort()).toEqual(["a", "b", "kid"]);
    expect(threadRows(rows).every((row) => row.depth === 0)).toBe(true);
  });

  it("still leaves shelves out of the inbox", () => {
    const rows = buildSessionList([thread({ id: "a" }), thread({ id: "gone", archivedAt: NOW })], NOW, {
      flat: true,
    });
    expect(threadRowIds(rows)).toEqual(["a"]);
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
    const pinned = thread({ id: "pinned", pinnedAt: NOW, createdAt: NOW - DAY });
    const fresh = thread({ id: "fresh", createdAt: NOW });
    expect([fresh, pinned].sort(byPinnedThenCreated).map((entry) => entry.id)).toEqual(["pinned", "fresh"]);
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
