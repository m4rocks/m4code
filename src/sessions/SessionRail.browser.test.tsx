import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { DEFAULT_LAYOUT, useShellLayout } from "@/shell/layout";
import { PaneLayout } from "@/shell/PaneLayout";
import { SessionRail } from "./SessionRail";
import "@/ui/theme.css";

/**
 * The rail takes the session list's place while a wide pane such as the editor borrows the sidebar's width. Its
 * selected item has to meet the conversation's sheet exactly as the full list's selected row does.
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

function seed(threads: ThreadSummary[], selected: string | null): void {
  useAppStore.setState({
    projects: [],
    threads: Object.fromEntries(threads.map((entry) => [entry.id, entry])),
  });
  useSelection.setState({ threadId: selected });
}

function renderRail() {
  const frame = document.createElement("div");
  Object.assign(frame.style, { display: "flex", width: "1200px", height: "820px" });
  document.body.replaceChildren(frame);
  return render(
    <PaneLayout
      left={<p>sessions</p>}
      main={<p>chat</p>}
      rail={<SessionRail />}
      split={<p>editor</p>}
    />,
    { container: frame },
  );
}

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  useShellLayout.setState(DEFAULT_LAYOUT);
  useSelection.setState({ threadId: null });
  useAppStore.setState({ projects: [], threads: {} });
});

describe("SessionRail", () => {
  it("joins the selected item to the conversation's sheet without a gap", async () => {
    seed([thread("one"), thread("two", { createdAt: NOW - 60_000 })], "one");
    useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true, split: { kind: "editor" } });
    renderRail();

    await expect.poll(() => document.getElementById("main")?.getBoundingClientRect().width).toBeGreaterThan(100);
    const selected = document.querySelector<HTMLElement>('[aria-current="true"]');
    expect(selected).not.toBeNull();
    const sheetLeft = document.getElementById("main")!.getBoundingClientRect().left;
    expect(Math.abs(sheetLeft - selected!.getBoundingClientRect().right)).toBeLessThan(0.5);
  });

  it("keeps the selected item joined when the rail overflows", async () => {
    const many = Array.from({ length: 20 }, (_, index) =>
      thread(`s${index}`, { createdAt: NOW - index * 60_000, pinnedAt: index === 0 ? NOW : null }),
    );
    seed(many, "s0");
    useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true, split: { kind: "editor" } });
    renderRail();

    await expect.poll(() => document.getElementById("main")?.getBoundingClientRect().width).toBeGreaterThan(100);
    const viewport = document.querySelector<HTMLElement>('[aria-label="Sessions"] [data-slot="scroll-area-viewport"]')!;
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    const selected = document.querySelector<HTMLElement>('[aria-current="true"]');
    expect(selected).not.toBeNull();
    const sheetLeft = document.getElementById("main")!.getBoundingClientRect().left;
    expect(Math.abs(sheetLeft - selected!.getBoundingClientRect().right)).toBeLessThan(0.5);
  });

  it("shows the New session button in an empty rail, selected on Home", () => {
    seed([], null);
    useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true, split: { kind: "editor" } });
    renderRail();

    const button = screen.getByRole("button", { name: "New session" });
    expect(button.getAttribute("aria-current")).toBe("page");
    expect(button.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(button.getBoundingClientRect().height).toBeGreaterThan(0);
  });

  it("joins the selected New session button to the sheet below its rounded corner", async () => {
    seed([], null);
    useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true, split: { kind: "editor" } });
    renderRail();

    await expect.poll(() => document.getElementById("main")?.getBoundingClientRect().width).toBeGreaterThan(100);
    const button = screen.getByRole("button", { name: "New session" });
    const sheetLeft = document.getElementById("main")!.getBoundingClientRect().left;
    const style = getComputedStyle(document.documentElement);
    const gap = parseFloat(style.getPropertyValue("--panel-gap"));
    const radius = parseFloat(style.getPropertyValue("--sheet-radius"));
    const centerTop = document.getElementById("center")!.getBoundingClientRect().top;
    expect(Math.abs(sheetLeft - button.getBoundingClientRect().right)).toBeLessThan(0.5);
    expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(centerTop + gap + radius - 0.5);
  });

  it("returns to Home from a selected session when New session is clicked", () => {
    seed([thread("one")], "one");
    useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true, split: { kind: "editor" } });
    renderRail();

    const button = screen.getByRole("button", { name: "New session" });
    expect(button.getAttribute("aria-current")).toBeNull();
    fireEvent.click(button);
    expect(useSelection.getState().threadId).toBeNull();
    expect(button.getAttribute("aria-current")).toBe("page");
  });

  it("keeps New session fixed above an overflowing list", async () => {
    const many = Array.from({ length: 20 }, (_, index) =>
      thread(`s${index}`, { createdAt: NOW - index * 60_000 }),
    );
    seed(many, "s0");
    useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true, split: { kind: "editor" } });
    renderRail();

    await expect.poll(() => document.getElementById("main")?.getBoundingClientRect().width).toBeGreaterThan(100);
    const viewport = document.querySelector<HTMLElement>('[aria-label="Sessions"] [data-slot="scroll-area-viewport"]')!;
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    const button = screen.getByRole("button", { name: "New session" });
    expect(viewport.contains(button)).toBe(false);
    const rail = screen.getByRole("navigation", { name: "Sessions" }).getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    expect(rect.top).toBeGreaterThanOrEqual(rail.top);
    expect(rect.bottom).toBeLessThanOrEqual(viewport.getBoundingClientRect().top);
  });

  it("marks pinned sessions and separates them from the others", () => {
    seed([thread("one", { pinnedAt: NOW }), thread("two", { createdAt: NOW - 60_000 })], "one");
    useShellLayout.setState({ ...DEFAULT_LAYOUT, leftOpen: true, split: { kind: "editor" } });
    renderRail();

    expect(screen.getByRole("button", { name: "Session one, pinned" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Session two" })).toBeTruthy();
    expect(document.querySelectorAll("svg.lucide-pin")).toHaveLength(1);
    expect(screen.getByRole("separator", { name: "End of pinned sessions" })).toBeTruthy();
  });
});
