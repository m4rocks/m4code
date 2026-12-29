import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { followClosed, setListCovers } from "./followClosed";
import { closedWithParent, departures, type SessionThread } from "./sessionList.logic";

const row = (id: string, createdAt: number, over: Partial<ThreadSummary> = {}) =>
  ({ id, createdAt, title: id, status: "idle", closedAt: null, snoozedUntil: null, pinnedAt: null, position: null, parentId: null, side: false, lastActivity: 0, lastVisitedAt: 0, ...over }) as ThreadSummary;
const list = (...rows: ThreadSummary[]) => Object.fromEntries(rows.map((thread) => [thread.id, thread]));

/** The desktop the sessions run on, as it last introduced itself. */
const desktop = (welcome: object) => ({ environments: { here: { id: "here", welcome } } }) as unknown as Partial<ReturnType<typeof useAppStore.getState>>;

const select = vi.fn((id: string | null) => useSelection.setState({ threadId: id }));
const real = useSelection.getState().select;
let stop: () => void;

// Newest first: c, b, a.
const all = [row("a", 1), row("b", 2), row("c", 3)] as const;

beforeEach(() => {
  useAppStore.setState({ threads: list(...all), threadHosts: { a: "here", b: "here", c: "here" }, ...desktop({}) });
  useSelection.setState({ threadId: "b", select });
  select.mockClear();
  stop = followClosed();
});

afterEach(() => {
  stop();
  setListCovers(false);
  useSelection.setState({ threadId: null, select: real });
  useAppStore.setState({ threads: {}, threadHosts: {}, environments: {} });
});

it("shows the next session when the one on screen closes or is deleted, and the new-session box after the last", () => {
  useAppStore.setState({ threads: list(all[0], row("b", 2, { closedAt: 5 }), all[2]) });
  expect(useSelection.getState().threadId).toBe("a");
  useAppStore.setState({ threads: list(row("b", 2, { closedAt: 5 }), all[2]) });
  expect(useSelection.getState().threadId).toBe("c");
  useAppStore.setState({ threads: list(row("b", 2, { closedAt: 5 }), row("c", 3, { closedAt: 6 })) });
  expect(useSelection.getState().threadId).toBeNull();
});

it("stays when another session closes, or when the one on screen was closed already", () => {
  useAppStore.setState({ threads: list(all[0], all[1], row("c", 3, { closedAt: 5 })) });
  expect(select).not.toHaveBeenCalled();
  useSelection.setState({ threadId: "c" });
  useAppStore.setState({ threads: list(all[0], all[1], row("c", 3, { closedAt: 5, title: "renamed" })) });
  expect(select).not.toHaveBeenCalled();
});

it("stays while its desktop is gone or starts over, which deletes nothing", () => {
  useAppStore.setState({ threads: {}, environments: {} });
  expect(select).not.toHaveBeenCalled();
  useAppStore.setState({ threads: list(...all), ...desktop({}) });
  useAppStore.setState({ threads: {}, ...desktop({}) });
  expect(select).not.toHaveBeenCalled();
});

it("opens nothing behind a phone's session list", () => {
  setListCovers(true);
  useAppStore.setState({ threads: list(all[0], row("b", 2, { closedAt: 5 }), all[2]) });
  expect(select).toHaveBeenCalledWith(null);
});

it("snoozing the session on screen moves to the next live session, and to the new-session box when none is left", () => {
  const later = Date.now() + 60_000;
  useAppStore.setState({ threads: list(row("a", 1, { closedAt: 5 }), all[1], all[2]) });
  expect(select).not.toHaveBeenCalled();
  // b leaves for the Snoozed shelf; a is closed, so the next live session in list order is c.
  useAppStore.setState({ threads: list(row("a", 1, { closedAt: 5 }), row("b", 2, { snoozedUntil: later }), all[2]) });
  expect(useSelection.getState().threadId).toBe("c");
  // Nothing live is left, closed and snoozed sessions skipped: the new-session box.
  useAppStore.setState({
    threads: list(row("a", 1, { closedAt: 5 }), row("b", 2, { snoozedUntil: later }), row("c", 3, { snoozedUntil: later })),
  });
  expect(useSelection.getState().threadId).toBeNull();
});

it("stays when another session is snoozed, or when the one on screen was snoozed already", () => {
  const later = Date.now() + 60_000;
  useAppStore.setState({ threads: list(all[0], all[1], row("c", 3, { snoozedUntil: later })) });
  expect(select).not.toHaveBeenCalled();
  // Opened from the Snoozed shelf, an update is not a departure.
  useSelection.setState({ threadId: "c" });
  useAppStore.setState({ threads: list(all[0], all[1], row("c", 3, { snoozedUntil: later, title: "renamed" })) });
  expect(select).not.toHaveBeenCalled();
});

it("moves on when a session is snoozed again after its snooze ran out", () => {
  // An expired snooze is no snooze: b is back in the list.
  useAppStore.setState({ threads: list(all[0], row("b", 2, { snoozedUntil: Date.now() - 60_000 }), all[2]) });
  expect(select).not.toHaveBeenCalled();
  useAppStore.setState({ threads: list(all[0], row("b", 2, { snoozedUntil: Date.now() + 60_000 }), all[2]) });
  expect(useSelection.getState().threadId).toBe("a");
});

it("opens nothing behind a phone's session list when the session on screen is snoozed", () => {
  setListCovers(true);
  useAppStore.setState({ threads: list(all[0], row("b", 2, { snoozedUntil: Date.now() + 60_000 }), all[2]) });
  expect(select).toHaveBeenCalledWith(null);
});

it("sends off what left the list for a shelf, not a subagent, a deletion or a crowd", () => {
  const before = list(...all, row("child", 4, { parentId: "a" }), row("shelved", 5, { closedAt: 1 }));
  const after = list(row("a", 1, { closedAt: 9 }), row("b", 2, { snoozedUntil: 99 }), row("child", 4, { parentId: "a", closedAt: 9 }), row("shelved", 5, { closedAt: 2 }));
  expect(departures(before, after, 10).map(({ thread, shelf }) => [thread.id, shelf, thread.closedAt])).toEqual([["a", "closed", null], ["b", "snoozed", null]]);
  const many = Array.from({ length: 4 }, (_, at) => row(`m${at}`, at));
  expect(departures(list(...many), list(...many.map((thread) => ({ ...thread, closedAt: 1 }))), 10)).toEqual([]);
});

it("counts a subagent as closed with the session it works for", () => {
  const threads: Record<string, SessionThread> = list(row("root", 1, { closedAt: 1 }), row("child", 2, { parentId: "root" }), row("other", 3), row("loop", 4, { parentId: "loop" }));
  expect(["root", "child", "other", "loop"].map((id) => closedWithParent(threads, threads[id]!))).toEqual([true, true, false, false]);
});
