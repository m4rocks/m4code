import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { DEFAULT_LAYOUT, useShellLayout } from "@/shell/layout";
import { PaneLayout } from "@/shell/PaneLayout";
import { SessionList } from "./SessionList";
import "@/ui/theme.css";

const host = vi.hoisted(() => ({
  triageThread: vi.fn(async () => null),
  moveThread: vi.fn(async () => null),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return { ...actual, api: { ...actual.api, ...host } };
});

/**
 * Dragging a session row lifts it in place: its width and its join to the conversation's sheet must stay put.
 */

const NOW = Date.now();

function thread(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    projectId: null,
    cwd: "/work/app",
    title: `Session ${id}`,
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: NOW,
    lastActivity: NOW - 60_000,
    lastVisitedAt: NOW,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    native: false,
    ...overrides,
  };
}

function listedIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-session-id]")].map(
    (row) => row.dataset.sessionId ?? "",
  );
}

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

beforeEach(() => {
  useAppStore.setState({
    projects: [],
    threads: {
      one: thread("one", { position: 2 }),
      two: thread("two", { position: 1 }),
    },
  });
  useSelection.setState({ threadId: "one" });
  useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  useShellLayout.setState(DEFAULT_LAYOUT);
  useSelection.setState({ threadId: null });
  useAppStore.setState({ projects: [], threads: {} });
  vi.clearAllMocks();
});

describe("dragging a session row", () => {
  it("keeps the row's width and its join to the sheet while it is lifted", async () => {
    const frame = document.createElement("div");
    Object.assign(frame.style, { display: "flex", width: "1200px", height: "820px" });
    document.body.replaceChildren(frame);
    render(<PaneLayout left={<SessionList />} main={<p>chat</p>} />, { container: frame });

    await expect.poll(() => document.getElementById("main")?.getBoundingClientRect().width).toBeGreaterThan(100);
    const group = document.querySelector<HTMLElement>('[data-session-group]')!;
    const row = group.querySelector<HTMLElement>('[data-session-id="one"]')!;
    const before = { width: group.getBoundingClientRect().width, right: row.getBoundingClientRect().right };
    const sheetLeft = document.getElementById("main")!.getBoundingClientRect().left;
    expect(Math.abs(sheetLeft - before.right)).toBeLessThan(0.5);

    fireEvent.pointerDown(group, {
      pointerId: 1,
      isPrimary: true,
      pointerType: "mouse",
      button: 0,
      buttons: 1,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: 100, clientY: 112 });
    fireEvent.pointerMove(document, { pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: 100, clientY: 130 });

    await waitFor(() => expect(group.className).toContain("opacity-90"));
    expect(group.getBoundingClientRect().width).toBe(before.width);
    expect(Math.abs(row.getBoundingClientRect().right - sheetLeft)).toBeLessThan(0.5);
    expect(Math.abs(document.getElementById("main")!.getBoundingClientRect().left - sheetLeft)).toBeLessThan(0.5);

    fireEvent.pointerCancel(document, { pointerId: 1, isPrimary: true, pointerType: "mouse" });
  });

  it("hides the separator while dragging across it in both directions", async () => {
    useAppStore.setState({
      projects: [],
      threads: {
        p1: thread("p1", { pinnedAt: NOW - 1000 }),
        p2: thread("p2", { pinnedAt: NOW - 2000 }),
        u1: thread("u1", { createdAt: NOW - 3000 }),
        u2: thread("u2", { createdAt: NOW - 4000 }),
      },
    });
    useSelection.setState({ threadId: null });
    const frame = document.createElement("div");
    Object.assign(frame.style, { display: "flex", width: "1200px", height: "820px" });
    document.body.replaceChildren(frame);
    render(<PaneLayout left={<SessionList />} main={<p>chat</p>} />, { container: frame });
    await expect.poll(() => document.getElementById("main")?.getBoundingClientRect().width).toBeGreaterThan(100);

    const group = (id: string) => document.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!.closest<HTMLElement>("[data-session-group]")!;
    const gap = (above: string, below: string) => group(below).getBoundingClientRect().top - group(above).getBoundingClientRect().bottom;
    const separators = () => document.querySelectorAll('[aria-label="End of pinned sessions"]');
    const drag = async (id: string, targetId: string) => {
      const source = group(id);
      const from = source.getBoundingClientRect();
      const to = group(targetId).getBoundingClientRect();
      const pointer = { pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, buttons: 1 };
      fireEvent.pointerDown(source, { ...pointer, clientX: from.x + 20, clientY: from.y + 20 });
      fireEvent.pointerMove(document, { ...pointer, clientX: from.x + 20, clientY: from.y + 32 });
      fireEvent.pointerMove(document, { ...pointer, clientX: to.x + 20, clientY: to.y + 20 });
      await waitFor(() => expect(source.className).toContain("opacity-90"));
      return () => fireEvent.pointerUp(document, { ...pointer, buttons: 0, clientX: to.x + 20, clientY: to.y + 20 });
    };

    expect(listedIds()).toEqual(["p1", "p2", "u1", "u2"]);
    expect(separators()).toHaveLength(1);
    const separator = document.querySelector<HTMLElement>('[aria-label="End of pinned sessions"]')!;
    const line = separator.getBoundingClientRect();
    const parent = separator.parentElement!.getBoundingClientRect();
    const leftInset = line.left - parent.left;
    expect(leftInset).toBeGreaterThan(0);
    expect(Math.abs(leftInset - (parent.right - line.right))).toBeLessThanOrEqual(1);
    const releasePin = await drag("u2", "p1");
    await waitFor(() => {
      expect(gap("p2", "u1")).toBeGreaterThanOrEqual(0);
      expect(gap("p2", "u1")).toBeLessThanOrEqual(6);
    });
    expect(separator.className).toContain("invisible");
    releasePin();
    await waitFor(() => expect(listedIds()).toEqual(["u2", "p1", "p2", "u1"]));
    expect(useAppStore.getState().threads.u2?.pinnedAt).not.toBeNull();
    expect(document.querySelectorAll("svg.lucide-pin")).toHaveLength(3);
    expect(separators()).toHaveLength(1);
    expect(document.querySelector<HTMLElement>('[aria-label="End of pinned sessions"]')!.className).not.toContain("invisible");
    await waitFor(() => expect(host.moveThread).toHaveBeenCalledTimes(1));
    expect(host.triageThread).toHaveBeenCalledWith("u2", "pin");

    const releaseUnpin = await drag("u2", "u1");
    expect(document.querySelector<HTMLElement>('[aria-label="End of pinned sessions"]')!.className).toContain("invisible");
    releaseUnpin();
    await waitFor(() => expect(listedIds()).toEqual(["p1", "p2", "u1", "u2"]));
    expect(useAppStore.getState().threads.u2?.pinnedAt).toBeNull();
    expect(document.querySelectorAll("svg.lucide-pin")).toHaveLength(2);
    expect(separators()).toHaveLength(1);
    await waitFor(() => expect(host.moveThread).toHaveBeenCalledTimes(2));
    expect(host.triageThread).toHaveBeenCalledWith("u2", "unpin");
  });
});
