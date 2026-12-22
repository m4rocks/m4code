import { expect, it } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { overview } from "./overview.logic";

const NOW = 1_000_000;
const thread = (id: string, status: string, over: Partial<ThreadSummary> = {}) =>
  ({ id, status, lastActivity: 100, lastVisitedAt: 50, createdAt: 1, parentId: null, side: false, closedAt: null, snoozedUntil: null, ...over }) as ThreadSummary;
const ids = (list: ThreadSummary[]) => list.map((item) => item.id);

it("groups the open sessions by what they need", () => {
  const groups = overview([
    thread("asks-new", "needsYou", { lastActivity: 300 }),
    thread("asks-old", "needsYou", { lastActivity: 200 }),
    thread("runs", "working"),
    thread("starts", "starting", { lastActivity: 150 }),
    thread("done", "idle"),
    thread("seen", "idle", { lastVisitedAt: 200 }),
    thread("limit", "limited"),
    thread("broke", "failed"),
    thread("closed", "needsYou", { closedAt: 5 }),
    thread("asleep", "needsYou", { snoozedUntil: NOW + 5 }),
    thread("child", "needsYou", { parentId: "runs" }),
  ], NOW);
  expect(ids(groups.waiting)).toEqual(["asks-old", "asks-new"]);
  expect(ids(groups.working)).toEqual(["starts", "runs"]);
  expect(ids(groups.finished)).toEqual(["done"]);
  expect(ids(groups.stopped)).toEqual(["limit", "broke"]);
});
