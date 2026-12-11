import { describe, expect, it } from "vite-plus/test";

import { buildSessionMenu, snoozeEntryId, type SessionMenuEntry } from "./sessionMenu.logic";
import type { SessionThread } from "./sessionList.logic";

const NOW = new Date(2024, 2, 6, 10, 0, 0).getTime();

function thread(overrides: Partial<SessionThread> = {}): SessionThread {
  return {
    id: "t1",
    projectId: "p1",
    cwd: "/work/app",
    title: "Session one",
    harness: "claude",
    status: "idle",
    createdAt: NOW - 3_600_000,
    lastActivity: NOW - 60_000,
    lastVisitedAt: NOW - 30_000,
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

function ids(entries: readonly SessionMenuEntry[]): string[] {
  return entries.flatMap((entry) => (entry.kind === "separator" ? [] : [entry.id]));
}

function action(entries: readonly SessionMenuEntry[], id: string) {
  const found = entries.find((entry) => entry.kind !== "separator" && entry.id === id);
  return found?.kind === "action" || found?.kind === "submenu" ? found : undefined;
}

describe("session menu", () => {
  it("offers the whole set in reading order", () => {
    expect(ids(buildSessionMenu(thread(), NOW))).toEqual([
      "rename",
      "pin",
      "snooze",
      "settle",
      "unread",
      "archive",
      "fork",
      "review",
      "compact",
      "delete",
    ]);
  });

  it("flips the entries the session's own state decides", () => {
    const entries = buildSessionMenu(
      thread({ pinnedAt: NOW, settledAt: NOW, archivedAt: NOW, snoozedUntil: NOW + 3_600_000 }),
      NOW,
    );
    expect(ids(entries)).toEqual([
      "rename",
      "unpin",
      "unsnooze",
      "unsettle",
      "unread",
      "unarchive",
      "fork",
      "review",
      "compact",
      "delete",
    ]);
  });

  it("marks a session read instead of unread when it moved unseen", () => {
    const entries = buildSessionMenu(thread({ lastVisitedAt: null }), NOW);
    expect(action(entries, "read")?.label).toBe("Mark read");
  });

  it("carries the wake time on each snooze entry", () => {
    const snooze = action(buildSessionMenu(thread(), NOW), "snooze");
    expect(snooze?.kind).toBe("submenu");
    if (snooze?.kind !== "submenu") return;
    expect(snooze.children.map((child) => child.label)).toEqual([
      "In 1 hour",
      "This evening",
      "Tomorrow",
      "Next week",
    ]);
    const first = snooze.children[0]!;
    expect(first.id).toBe(`snooze:hour:${NOW + 3_600_000}`);
    expect(first.hint).toBeTruthy();
    expect(snoozeEntryId({ id: "hour", label: "", when: "", until: NOW + 3_600_000 })).toBe(
      `snooze:hour:${NOW + 3_600_000}`,
    );
  });

  it("will not snooze a session that waits on the user", () => {
    for (const status of ["needsYou", "working", "failed"] as const) {
      const snooze = action(buildSessionMenu(thread({ status }), NOW), "snooze");
      expect(snooze?.kind === "submenu" && snooze.disabled).toBe(status === "needsYou");
    }
  });

  it("ends with a destructive delete", () => {
    const entries = buildSessionMenu(thread(), NOW);
    expect(entries[entries.length - 1]).toMatchObject({ kind: "action", id: "delete", destructive: true });
  });
});
