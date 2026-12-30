import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ThreadStatus } from "@/protocol/ThreadStatus";

import { newThread } from "./sessions.ts";
import { StayAwake } from "./stay-awake.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup() {
  let allowed = true;
  const holds: boolean[] = [];
  const awake = new StayAwake({ allowed: () => allowed, hold: (on) => void holds.push(on) });
  const status = (id: string, status: ThreadStatus, closedAt: number | null = null) =>
    awake.hear({ type: "thread", seq: 0, thread: { ...newThread("/p", null, "claude"), id, status, closedAt } });
  const allow = (on: boolean) => {
    allowed = on;
    awake.refresh();
  };
  return { awake, holds, status, allow };
}

it("sessions at rest never hold the computer awake", () => {
  const { holds, status, allow } = setup();
  allow(true);
  for (const at of ["stopped", "idle", "limited", "failed"] as const) status("a", at);
  vi.runAllTimers();
  expect(holds).toEqual([]);
});

it("holds it once for a turn, through a question, and lets go a minute after the last one", () => {
  const { holds, status } = setup();
  status("a", "starting");
  status("a", "working");
  status("b", "working");
  status("a", "needsYou");
  status("b", "idle");
  vi.advanceTimersByTime(600_000);
  expect(holds).toEqual([true]);
  status("a", "idle");
  vi.advanceTimersByTime(59_000);
  expect(holds).toEqual([true]);
  vi.advanceTimersByTime(1_000);
  expect(holds).toEqual([true, false]);
});

it("a turn that follows within the minute keeps it, and starts the minute anew when it ends", () => {
  const { holds, status } = setup();
  status("a", "working");
  status("a", "idle");
  vi.advanceTimersByTime(50_000);
  status("a", "working");
  vi.advanceTimersByTime(50_000);
  status("a", "idle");
  vi.advanceTimersByTime(50_000);
  expect(holds).toEqual([true]);
  vi.advanceTimersByTime(10_000);
  expect(holds).toEqual([true, false]);
});

it("a session closed or deleted in the middle of its turn lets go", () => {
  const { awake, holds, status } = setup();
  status("a", "working");
  status("b", "working");
  status("a", "working", 1);
  awake.hear({ type: "threadRemoved", seq: 0, id: "b" });
  vi.runAllTimers();
  expect(holds).toEqual([true, false]);
});

it("the setting lets go at once, and takes hold again of a turn still running", () => {
  const { holds, status, allow } = setup();
  allow(false);
  status("a", "working");
  expect(holds).toEqual([]);
  allow(true);
  allow(false);
  allow(true);
  expect(holds).toEqual([true, false, true]);
});

it("nothing is let go after the host closed", () => {
  const { awake, holds, status } = setup();
  status("a", "working");
  status("a", "idle");
  awake.close();
  vi.runAllTimers();
  expect(holds).toEqual([true]);
});
