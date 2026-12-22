import { expect, it } from "vite-plus/test";

import { nextWaiting, type SessionThread } from "./sessionList.logic";

const thread = (id: string, lastActivity: number, over: Partial<SessionThread> = {}) =>
  ({ id, lastActivity, status: "needsYou", closedAt: null, parentId: null, ...over }) as SessionThread;

it("goes through the waiting sessions, the longest waiting first", () => {
  const threads = [thread("late", 30), thread("first", 10), thread("busy", 1, { status: "working" }), thread("closed", 2, { closedAt: 5 }), thread("child", 3, { parentId: "late" }), thread("second", 20)];
  expect(nextWaiting(threads, null)).toBe("first");
  expect(nextWaiting(threads, "busy")).toBe("first");
  expect(nextWaiting(threads, "first")).toBe("second");
  expect(nextWaiting(threads, "late")).toBe("first");
  expect(nextWaiting([thread("busy", 1, { status: "working" })], null)).toBeNull();
});
