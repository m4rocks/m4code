import { expect, it } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { paletteSessions, sortedGroups } from "./palette.logic";

const thread = (id: string, over: Partial<ThreadSummary>) =>
  ({ id, status: "idle", closedAt: null, parentId: null, lastActivity: 0, ...over }) as ThreadSummary;

it("offers waiting sessions first, then recent ones, leaving out the open, closed and child ones", () => {
  const threads = [
    thread("old", { lastActivity: 1 }),
    thread("new", { lastActivity: 9 }),
    thread("waiting", { status: "needsYou", lastActivity: 2 }),
    thread("closed", { closedAt: 5, lastActivity: 99 }),
    thread("child", { parentId: "new", lastActivity: 99 }),
    thread("current", { lastActivity: 99 }),
  ];
  expect(paletteSessions(threads, "current", null).map((t) => t.id)).toEqual(["waiting", "new", "old"]);
  expect(paletteSessions(threads, "current", 2).map((t) => t.id)).toEqual(["waiting", "new"]);
});

it("puts the groups in the order they are used and unknown ones last", () => {
  const command = (id: string, group?: string) => ({ id, title: id, group, run: () => {} });
  const groups = sortedGroups([command("a", "Other"), command("b", "View"), command("c", "Sessions"), command("d", "View")]);
  expect(groups.map(([name, list]) => [name, list.map((c) => c.id)])).toEqual([["Sessions", ["c"]], ["View", ["b", "d"]], ["Other", ["a"]]]);
});

it("omits hidden commands from the palette", () => {
  const command = (id: string, hidden?: boolean) => ({ id, title: id, group: "View", hidden, run: () => {} });
  const groups = sortedGroups([command("a"), command("b", true), command("c")]);
  expect(groups.map(([name, list]) => [name, list.map((c) => c.id)])).toEqual([["View", ["a", "c"]]]);
});
