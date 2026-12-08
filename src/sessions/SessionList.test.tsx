import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Project } from "@/protocol/Project";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { SessionList } from "./SessionList";

/**
 * The list as the sidebar draws it: the rows it makes from the workspace store, the filter box over them, and
 * what a click does. Grouping and the snooze arithmetic are covered by `sessionList.logic.test.ts`.
 */

const host = vi.hoisted(() => ({
  triageThread: vi.fn(async () => null),
  renameThread: vi.fn(async () => null),
  deleteThread: vi.fn(async () => null),
  updateProject: vi.fn(async () => null),
  removeProject: vi.fn(async () => null),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return { ...actual, api: { ...actual.api, ...host } };
});

const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "t1",
    projectId: "p1",
    cwd: "/work/app",
    title: "Session one",
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: NOW - HOUR,
    lastActivity: NOW - MINUTE,
    lastVisitedAt: NOW,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    limitPolicy: { kind: "pause" },
    ...overrides,
  };
}

const projects: Project[] = [
  { id: "p1", name: "app", path: "/work/app", branch: "main", remote: null, trusted: true, addedAt: 1 },
];

function seed(threads: ThreadSummary[], list: Project[] = projects): void {
  useAppStore.setState({
    projects: list,
    threads: Object.fromEntries(threads.map((entry) => [entry.id, entry])),
  });
}

function listedIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-session-id]")].map(
    (row) => row.dataset.sessionId ?? "",
  );
}

beforeEach(() => {
  useSelection.setState({ threadId: null });
  seed([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the session list", () => {
  it("lists sessions under their project, pinned first", () => {
    seed([
      thread({ id: "fresh", title: "Fresh", lastActivity: NOW - MINUTE }),
      thread({ id: "pinned", title: "Pinned", lastActivity: NOW - 5 * HOUR, pinnedAt: NOW - DAY_MS }),
    ]);
    render(<SessionList />);

    expect(screen.getByText("app")).toBeTruthy();
    expect(listedIds()).toEqual(["pinned", "fresh"]);
  });

  it("keeps a working session in the list beside the settled ones", () => {
    seed([
      thread({ id: "working", title: "Working", status: "working" }),
      thread({ id: "waiting", title: "Waiting", status: "needsYou" }),
      thread({ id: "done", title: "Done", status: "idle" }),
    ]);
    render(<SessionList />);

    expect(listedIds().sort()).toEqual(["done", "waiting", "working"]);
  });

  it("tucks snoozed and archived sessions onto shelves", () => {
    seed([
      thread({ id: "live", title: "Live" }),
      thread({ id: "later", title: "Later", snoozedUntil: NOW + HOUR }),
      thread({ id: "gone", title: "Gone", archivedAt: NOW - HOUR }),
    ]);
    render(<SessionList />);

    expect(listedIds()).toEqual(["live"]);
    fireEvent.click(screen.getByRole("button", { name: /Snoozed/ }));
    expect(listedIds()).toEqual(["live", "later"]);
    fireEvent.click(screen.getByRole("button", { name: /Archived/ }));
    expect(listedIds()).toEqual(["live", "later", "gone"]);
  });

  it("filters the list by title", () => {
    seed([
      thread({ id: "chat", title: "Rework the chat" }),
      thread({ id: "docs", title: "Write the docs" }),
    ]);
    render(<SessionList />);

    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "chat" } });
    expect(listedIds()).toEqual(["chat"]);
  });

  it("opens a session when its row is clicked", () => {
    seed([thread({ id: "t1", title: "Rework the chat" })]);
    render(<SessionList />);

    fireEvent.click(screen.getByText("Rework the chat"));
    expect(useSelection.getState().threadId).toBe("t1");
  });

  it("folds a settled parent's children until they are asked for", () => {
    seed([
      thread({ id: "parent", title: "Parent", settledAt: NOW - HOUR }),
      thread({ id: "child", title: "Child", parentId: "parent", createdAt: NOW - 2 * HOUR }),
    ]);
    render(<SessionList />);

    expect(listedIds()).toEqual(["parent"]);
    fireEvent.click(screen.getByRole("button", { name: "Show sessions under Parent" }));
    expect(listedIds()).toEqual(["parent", "child"]);
  });

  it("shows the children of a parent that is still going", () => {
    seed([
      thread({ id: "parent", title: "Parent", status: "working" }),
      thread({ id: "child", title: "Child", parentId: "parent" }),
    ]);
    render(<SessionList />);

    expect(listedIds()).toEqual(["parent", "child"]);
  });

  it("folds a project's sessions away", () => {
    seed([
      thread({ id: "one", title: "One" }),
      thread({ id: "two", title: "Two", lastActivity: NOW - 2 * HOUR }),
    ]);
    render(<SessionList />);

    expect(listedIds()).toHaveLength(2);
    fireEvent.click(screen.getByTitle("/work/app"));
    expect(listedIds()).toEqual([]);
    expect(screen.getByTitle("/work/app")).toBeTruthy();
  });

  it("opens a row's menu from its hover button", async () => {
    seed([thread({ id: "t1", title: "Rework the chat" })]);
    render(<SessionList />);

    const trigger = screen.getByRole("button", { name: "Session actions for Rework the chat" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.pointerUp(trigger, { button: 0 });
    fireEvent.click(trigger);

    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Pin" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeTruthy();
  });

  it("says so when the filter matches nothing", () => {
    seed([thread({ id: "one", title: "One" })]);
    render(<SessionList />);

    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "zzz" } });
    expect(screen.getByText("No session matches.")).toBeTruthy();
  });
});

const DAY_MS = 24 * HOUR;
