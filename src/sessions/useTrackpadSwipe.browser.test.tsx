import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useAppStore } from "@/runtime/store";
import { SessionList } from "./SessionList";
import "@/ui/theme.css";

const host = vi.hoisted(() => ({ triageThread: vi.fn(async () => null) }));
const keys = vi.hoisted(() => ({ mac: true }));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return { ...actual, api: { ...actual.api, ...host } };
});
vi.mock("@/shell/commands/keybindings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shell/commands/keybindings")>()),
  isMac: () => keys.mac,
}));

const thread = (id: string, position: number): ThreadSummary => ({
  id, projectId: null, cwd: "/work/app", title: `Session ${id}`, harness: "claude", model: null, effort: null,
  permission: null, status: "idle", statusReason: null, createdAt: Date.now(), lastActivity: Date.now(),
  lastVisitedAt: Date.now(), snoozedUntil: null, pinnedAt: null, closedAt: null, position, parentId: null,
  side: false, worktree: null, tokens: 0, costUsd: null, context: null, native: false,
});

beforeEach(() => {
  keys.mac = true;
  useAppStore.setState({ projects: [], threads: { one: thread("one", 3), two: thread("two", 2), three: thread("three", 1) } });
  const frame = document.createElement("div");
  Object.assign(frame.style, { display: "flex", width: "300px", height: "600px" });
  document.body.replaceChildren(frame);
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ projects: [], threads: {} });
  vi.clearAllMocks();
});

const show = () => render(<SessionList />, { container: document.body.firstElementChild as HTMLElement });
const row = (id: string) => document.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
const shift = (id: string) => row(id).closest<HTMLElement>("[data-swipe-content]")?.style.transform ?? "";
const frame = () => new Promise((done) => setTimeout(done, 16));
const quiet = () => new Promise((done) => setTimeout(done, 250));

/** Turns the wheel over whatever is at a point, as the trackpad does: the row there can change on the way. */
async function turn(at: { x: number; y: number }, steps: [number, number][], init: WheelEventInit = {}): Promise<WheelEvent[]> {
  const sent: WheelEvent[] = [];
  for (const [deltaX, deltaY] of steps) {
    const event = new WheelEvent("wheel", { deltaX, deltaY, bubbles: true, cancelable: true, ...init });
    document.elementFromPoint(at.x, at.y)!.dispatchEvent(event);
    sent.push(event);
    await frame();
  }
  return sent;
}
const middle = (id: string) => {
  const { x, y, width, height } = row(id).getBoundingClientRect();
  return { x: x + width / 2, y: y + height / 2 };
};
const times = (count: number, step: [number, number]) => Array.from({ length: count }, () => step);

it("closes a row swiped left, and follows the fingers on the way", async () => {
  show();
  const sent = await turn(middle("one"), times(9, [20, 1]));
  expect(shift("one")).toMatch(/^translateX\(-\d/);
  expect(sent.every((event) => event.defaultPrevented)).toBe(true);
  expect(host.triageThread).not.toHaveBeenCalled();
  await expect.poll(() => host.triageThread.mock.calls).toEqual([["one", "close"]]);
});

it("snoozes a row swiped right", async () => {
  show();
  await turn(middle("one"), times(9, [-20, 0]));
  await expect.poll(() => useAppStore.getState().threads.one?.snoozedUntil ?? 0).toBeGreaterThan(Date.now());
  expect(useAppStore.getState().threads.one?.closedAt).toBeNull();
});

it("puts the row back when it did not go far enough, or was brought back", async () => {
  show();
  await turn(middle("one"), times(7, [20, 0]));
  expect(shift("one")).toBe("translateX(-140px)");
  await quiet();
  expect(shift("one")).toBe("");
  await turn(middle("one"), [...times(9, [20, 0]), ...times(6, [-20, 0])]);
  await quiet();
  expect(shift("one")).toBe("");
  expect(host.triageThread).not.toHaveBeenCalled();
});

it("closes only the one row however long the inertia goes on", async () => {
  show();
  const coast = Array.from({ length: 90 }, (_, index): [number, number] => [Math.max(1, Math.round(60 * 0.95 ** index)), 0]);
  await turn(middle("one"), [[10, 0], [40, 0], ...coast]);
  await quiet();
  expect(host.triageThread.mock.calls).toEqual([["one", "close"]]);
  expect(shift("two")).toBe("");
});

it("keeps a vertical scroll locked across continuous turns", async () => {
  show();
  const at = middle("one");
  const wheel = (deltaX: number, deltaY: number) => {
    document.elementFromPoint(at.x, at.y)!.dispatchEvent(
      new WheelEvent("wheel", { deltaX, deltaY, bubbles: true, cancelable: true }),
    );
  };
  wheel(2, 20);
  await frame();
  await new Promise((done) => setTimeout(done, 60));
  wheel(2, 20);
  await new Promise((done) => setTimeout(done, 80));
  wheel(20, 0);
  await frame();
  expect(shift("one")).toBe("");
  await quiet();
  expect(host.triageThread).not.toHaveBeenCalled();
});

it("leaves scrolling, pinching and Shift with a mouse wheel alone", async () => {
  show();
  const scrolled = await turn(middle("one"), [...times(3, [2, 20]), ...times(10, [20, 0])]);
  await quiet();
  const others = [
    ...(await turn(middle("one"), times(10, [20, 0]), { ctrlKey: true })),
    ...(await turn(middle("one"), times(10, [20, 0]), { shiftKey: true })),
  ];
  await quiet();
  expect([...scrolled, ...others].some((event) => event.defaultPrevented)).toBe(false);
  expect(host.triageThread).not.toHaveBeenCalled();
});

it("closes nothing when the row leaves or is picked up before the swipe ends", async () => {
  const { rerender } = show();
  await turn(middle("one"), times(9, [20, 0]));
  rerender(<SessionList query="session two" />);
  await expect.poll(() => row("one")).toBeNull();
  await quiet();
  expect(host.triageThread).not.toHaveBeenCalled();

  rerender(<SessionList />);
  await expect.poll(() => row("one")).toBeTruthy();
  const at = middle("one");
  await turn(at, times(9, [20, 0]));
  const pointer = { pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, buttons: 1, clientX: at.x };
  fireEvent.pointerDown(row("one"), { ...pointer, clientY: at.y });
  fireEvent.pointerMove(document, { ...pointer, clientY: at.y + 12 });
  await quiet();
  expect(host.triageThread).not.toHaveBeenCalled();
  expect(shift("one")).toBe("");
  fireEvent.pointerCancel(document, { ...pointer, clientY: at.y + 12 });
});

it("does not add a swipe on one row to a swipe on the next", async () => {
  show();
  await turn(middle("one"), times(5, [20, 0]));
  await turn(middle("two"), times(5, [20, 0]));
  await quiet();
  expect(host.triageThread).not.toHaveBeenCalled();
  expect([shift("one"), shift("two")]).toEqual(["", ""]);
});

it("leaves sideways turns beside the rows to whatever is there", async () => {
  show();
  const below = await turn({ x: 150, y: 500 }, times(6, [6, 0]));
  expect(below.some((event) => event.defaultPrevented)).toBe(false);
});

it("does not swipe by wheel off a Mac", async () => {
  keys.mac = false;
  show();
  await turn(middle("one"), times(10, [20, 0]));
  await quiet();
  expect(host.triageThread).not.toHaveBeenCalled();
});
