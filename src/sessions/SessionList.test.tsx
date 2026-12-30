import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Project } from "@/protocol/Project";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { whileChanging } from "@/runtime/sessionChanges";
import { useAppStore, type EnvironmentState } from "@/runtime/store";
import { setClosed } from "@/runtime/writes";

import { moveSession, regenerateSessionTitle } from "./sessionActions";
import { buildSessionMenu } from "./sessionMenu.logic";
import { SessionList } from "./SessionList";

/**
 * The list as the sidebar draws it: the rows it makes from the workspace store, the filter box over them, and
 * what a click does. Grouping and the snooze arithmetic are covered by `sessionList.logic.test.ts`.
 */

const host = vi.hoisted(() => ({
  triageThread: vi.fn(async () => null),
  moveThread: vi.fn(async () => null),
  renameThread: vi.fn(async () => null),
  regenerateThreadTitle: vi.fn(async () => "Generated title"),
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

const originalRect = Element.prototype.getBoundingClientRect;

beforeEach(() => {
  // An open shelf virtualizes its rows by measuring its scroller, which happy-dom reports as zero-sized.
  Element.prototype.getBoundingClientRect = function rect() {
    return { x: 0, y: 0, top: 0, left: 0, right: 280, bottom: 300, width: 280, height: 300, toJSON: () => ({}) } as DOMRect;
  };
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 300 });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 280 });
  // Each row measures one session row tall.
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 30 });
  useSelection.setState({ threadId: null });
  useAppStore.setState({ welcome: null });
  seed([]);
});

afterEach(() => {
  useAppStore.setState({ environments: {}, threadHosts: {} });
  cleanup();
  Element.prototype.getBoundingClientRect = originalRect;
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
  vi.clearAllMocks();
});

describe("the session list", () => {
  it("lists every session in one list, pinned first with a pin and a group separator", () => {
    seed([
      thread({ id: "fresh", title: "Fresh", lastActivity: NOW - MINUTE }),
      thread({ id: "pinned", title: "Pinned", lastActivity: NOW - 5 * HOUR, pinnedAt: NOW - DAY_MS }),
    ]);
    render(<SessionList />);

    expect(listedIds()).toEqual(["pinned", "fresh"]);
    expect(screen.getAllByText("app")).toHaveLength(2);
    expect(screen.getByRole("button", { name: /^Pinned,.*pinned/ })).toBeTruthy();
    expect(document.querySelector('[data-session-id="pinned"] svg.lucide-pin')).not.toBeNull();
    expect(document.querySelector('[data-session-id="fresh"] svg.lucide-pin')).toBeNull();
    expect(screen.getByRole("separator", { name: "End of pinned sessions" })).toBeTruthy();
  });

  it("draws no group separator when only one pinned group is visible", () => {
    seed([
      thread({ id: "pinned-1", pinnedAt: NOW - 2 * MINUTE }),
      thread({ id: "pinned-2", pinnedAt: NOW - MINUTE }),
    ]);
    const first = render(<SessionList />);
    expect(screen.queryByRole("separator")).toBeNull();
    first.unmount();

    seed([thread({ id: "fresh-1" }), thread({ id: "fresh-2" })]);
    render(<SessionList />);
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("draws the group separator only when a filter leaves both groups visible", () => {
    seed([
      thread({ id: "pinned", title: "Pinned match", pinnedAt: NOW - MINUTE }),
      thread({ id: "fresh", title: "Fresh match" }),
      thread({ id: "other", title: "Other" }),
    ]);
    const both = render(<SessionList query="match" />);
    expect(listedIds()).toEqual(["pinned", "fresh"]);
    expect(screen.getByRole("separator", { name: "End of pinned sessions" })).toBeTruthy();
    both.unmount();

    render(<SessionList query="pinned" />);
    expect(listedIds()).toEqual(["pinned"]);
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("keeps two projects' sessions in one list, newest started first", () => {
    seed(
      [
        thread({ id: "other-fresh", projectId: "p2", cwd: "/work/other", title: "Other", createdAt: NOW - MINUTE }),
        thread({ id: "app-old", projectId: "p1", title: "App", createdAt: NOW - 2 * HOUR, lastActivity: NOW }),
      ],
      [...projects, { id: "p2", name: "other", path: "/work/other", branch: "main", remote: null, trusted: true, addedAt: 2 }],
    );
    render(<SessionList />);

    expect(listedIds()).toEqual(["other-fresh", "app-old"]);
    expect(screen.queryByText("other")).toBeTruthy();
    expect(screen.queryByText("app")).toBeTruthy();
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

  it("tucks snoozed and closed sessions onto shelves", () => {
    seed([
      thread({ id: "live", title: "Live" }),
      thread({ id: "later", title: "Later", snoozedUntil: NOW + HOUR }),
      thread({ id: "gone", title: "Gone", closedAt: NOW - HOUR }),
    ]);
    render(<SessionList />);

    expect(listedIds()).toEqual(["live"]);
    fireEvent.click(screen.getByRole("button", { name: /Snoozed/ }));
    expect(listedIds()).toEqual(["live", "later"]);
    // One shelf open at a time: opening Closed folds Snoozed.
    fireEvent.click(screen.getByRole("button", { name: /Closed/ }));
    expect(listedIds()).toEqual(["live", "gone"]);
  });

  it("fades the foot of the list and of an open shelf, and animates shelves open", () => {
    seed([
      thread({ id: "live", title: "Live" }),
      thread({ id: "later", title: "Later", snoozedUntil: NOW + HOUR }),
      thread({ id: "gone", title: "Gone", closedAt: NOW - HOUR }),
    ]);
    render(<SessionList />);

    const shelves = document.querySelector<HTMLElement>('[aria-label="Shelves"]')!;
    const fades = () => document.querySelectorAll<HTMLElement>("[data-list-fade]");
    expect(fades()).toHaveLength(1);
    const fade = fades()[0];
    expect(fade!.className).toContain("linear-gradient");
    expect(fade!.className).toContain("pointer-events-none");
    // A folded shelf's content stays hidden until it opens.
    expect(shelves.querySelector<HTMLElement>('[data-slot="collapsible-content"]')!.hidden).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Snoozed/ }));
    const content = [...shelves.querySelectorAll<HTMLElement>('[data-slot="collapsible-content"]')].find(
      (element) => element.dataset.state === "open",
    )!;
    expect(content.hidden).toBe(false);
    expect(content.className).toContain("data-open:animate-shelf-open");
    expect(content.querySelector('[data-session-id="later"]')).not.toBeNull();
    // The list keeps its own, and the shelf's rows have one over whatever is under them.
    expect(fades()).toHaveLength(2);
    expect(content.querySelector("[data-list-fade]")).not.toBeNull();
  });

  it("draws only the rows in view of a long Closed shelf", () => {
    seed(
      Array.from({ length: 300 }, (_, index) =>
        thread({ id: `closed${index}`, title: `Closed ${index}`, closedAt: NOW - index * MINUTE }),
      ),
    );
    render(<SessionList />);

    fireEvent.click(screen.getByRole("button", { name: /Closed/ }));
    const drawn = listedIds();
    expect(drawn[0]).toBe("closed0");
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn.length).toBeLessThan(50);
  });

  it("opens a session when its row is clicked", () => {
    seed([thread({ id: "t1", title: "Rework the chat" })]);
    render(<SessionList />);

    fireEvent.click(screen.getByText("Rework the chat"));
    expect(useSelection.getState().threadId).toBe("t1");
  });

  it("tucks closed sessions under a folded Closed shelf", () => {
    seed([thread({ id: "live", title: "Live" }), thread({ id: "finished", title: "Finished", closedAt: NOW - HOUR })]);
    render(<SessionList />);

    expect(listedIds()).toEqual(["live"]);
    fireEvent.click(screen.getByRole("button", { name: /Closed/ }));
    expect(listedIds()).toEqual(["live", "finished"]);
  });

  it("closes a session from its row, once its send-off lands", async () => {
    seed([thread({ id: "live", title: "Live" })]);
    render(<SessionList />);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    // A second click while it flies (its row hidden under the flying copy) does not close it twice.
    fireEvent.click(screen.getByRole("button", { name: "Close", hidden: true }));
    // The row drops into the Closed shelf first; the write follows, so the list rearranges once, under the animation.
    await waitFor(() => expect(host.triageThread).toHaveBeenCalledWith("live", "close"), { timeout: 3000 });
    expect(host.triageThread).toHaveBeenCalledTimes(1);
  });

  it("marks the flying send-off copy with a centered icon over the row's tint", async () => {
    seed([thread({ id: "live", title: "Live" })]);
    render(<SessionList />);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // The copy is in the air until it lands: tint and mark ride on top of the copied row, the mark centered.
    const ghost = document.body.querySelector<HTMLElement>(":scope > [aria-hidden='true']");
    expect(ghost).not.toBeNull();
    const mark = ghost!.lastElementChild as HTMLElement;
    const wash = mark.previousElementSibling as HTMLElement;
    expect(mark.style.left).toBe("50%");
    expect(mark.style.marginLeft).toBe("-9px");
    // The tint comes after the copied row in the copy, so the row's own background cannot bury it.
    expect([...ghost!.children].indexOf(wash)).toBeGreaterThan(0);
    await waitFor(() => expect(host.triageThread).toHaveBeenCalledWith("live", "close"), { timeout: 3000 });
  });

  it("shelves a session that moved to another device without a send-off", async () => {
    seed([thread({ id: "live", title: "Live" }), thread({ id: "moved", title: "Moved" })]);
    render(<SessionList />);
    let putAway = () => {};
    let done: Promise<void> | undefined;
    act(() => {
      done = whileChanging("moved", "moved", async () => {
        await new Promise<void>((resolve) => (putAway = resolve));
        setClosed("moved", true);
      });
    });
    expect(listedIds()).toEqual(["live"]);
    expect(screen.queryByRole("button", { name: /Closed/ })).toBeNull();
    await act(async () => {
      putAway();
      await done;
    });
    expect(listedIds()).toEqual(["live"]);
    expect(screen.getByRole("button", { name: /Closed/ })).toBeTruthy();
    // Another test's copy may still be in the air.
    const flying = [...document.body.querySelectorAll(":scope > [aria-hidden='true']")];
    expect(flying.filter((copy) => copy.textContent?.includes("Moved"))).toEqual([]);
  });

  it("draws the title as a skeleton until the new one is there", async () => {
    let answer = (_title: string) => {};
    host.regenerateThreadTitle.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    seed([thread({ id: "t1", title: "Old title" })]);
    render(<SessionList />);
    act(() => regenerateSessionTitle("t1"));
    expect(screen.getByText("Old title").className).toContain("skeleton");
    expect(document.querySelectorAll(".skeleton")).toHaveLength(1);
    await act(async () => answer("New title"));
    expect(screen.getByText("New title").className).not.toContain("skeleton");
  });

  it("closes a live session on middle click without opening it", async () => {
    seed([thread({ id: "live", title: "Live" })]);
    render(<SessionList />);

    const row = document.querySelector<HTMLElement>('[data-session-id="live"]')!;
    fireEvent(row, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    await waitFor(() => expect(host.triageThread).toHaveBeenCalledWith("live", "close"), { timeout: 3000 });
    expect(useSelection.getState().threadId).toBeNull();

  });

  it("leaves a closed session alone on middle click", () => {
    seed([thread({ id: "gone", title: "Gone", closedAt: NOW - HOUR })]);
    render(<SessionList />);

    fireEvent.click(screen.getByRole("button", { name: /Closed/ }));
    const closed = document.querySelector<HTMLElement>('[data-session-id="gone"]')!;
    fireEvent(closed, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(host.triageThread).not.toHaveBeenCalled();
  });

  it("keeps subagents out of the left session list", () => {
    seed([
      thread({ id: "parent", title: "Parent", status: "working" }),
      thread({ id: "child", title: "Child", parentId: "parent" }),
    ]);
    render(<SessionList />);

    expect(listedIds()).toEqual(["parent"]);
  });

  it("puts no menu button on a row: its menu is the right-click one", () => {
    seed([thread({ id: "t1", title: "Rework the chat" })]);
    render(<SessionList />);

    expect(screen.queryByRole("button", { name: /^Session actions/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Snooze" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("opens the right-click menu for the row under the pointer", async () => {
    seed([thread({ id: "t1", title: "Rework the chat" }), thread({ id: "t2", title: "Fix the build", pinnedAt: 1 })]);
    render(<SessionList />);

    // One menu serves the list: it is built for the pinned row that was clicked, not the other one.
    const row = screen.getByRole("button", { name: /^Fix the build,/ });
    fireEvent.contextMenu(row, { button: 2, clientX: 10, clientY: 10 });

    expect(await screen.findByRole("menuitem", { name: "Unpin" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Pin" })).toBeNull();
  });

  it("opens the row's menu on a long press", async () => {
    seed([thread({ id: "t1", title: "Rework the chat" }), thread({ id: "t2", title: "Fix the build", pinnedAt: 1 })]);
    render(<SessionList />);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const row = screen.getByRole("button", { name: /^Fix the build,/ });
      fireEvent.pointerDown(row, { pointerType: "touch", clientX: 10, clientY: 10 });
      act(() => {
        vi.advanceTimersByTime(800);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(await screen.findByRole("menuitem", { name: "Unpin" })).toBeTruthy();
  });

  it("names a session's device only when there is more than one to tell apart, or it is away", () => {
    const env = (id: string, name: string) => ({ id, name, isLocal: id === "env-1", status: "open", peers: [] as EnvironmentState["peers"] }) as EnvironmentState;
    seed([thread({ id: "t1", title: "Session one" })]);
    useAppStore.setState({ threadHosts: { t1: "env-1" }, environments: { "env-1": env("env-1", "workstation-1") } });
    render(<SessionList />);
    expect(screen.queryByText("workstation-1")).toBeNull();

    act(() => useAppStore.setState({ environments: { "env-1": env("env-1", "workstation-1"), "env-2": env("env-2", "laptop") } }));
    expect(screen.getByText("workstation-1")).toBeTruthy();

    act(() => useAppStore.setState({ environments: { "env-1": { ...env("env-1", "workstation-1"), status: "reconnecting" } } }));
    expect(screen.getByText("workstation-1")).toBeTruthy();
    expect(screen.getByText("· reconnecting")).toBeTruthy();

    act(() => useAppStore.setState({ environments: { "env-1": { ...env("env-1", "workstation-1"), status: "offline" } } }));
    expect(screen.getByText("workstation-1")).toBeTruthy();
    expect(screen.getByText("· offline")).toBeTruthy();
  });

  it("reorders a session optimistically, pins before moving across groups, and rolls back on failure", async () => {
    seed([thread({ id: "t1", position: 100, pinnedAt: null })]);
    const calls: string[] = [];
    host.triageThread.mockImplementationOnce(async () => {
      calls.push("pin");
      return null;
    });
    host.moveThread.mockImplementationOnce(async () => {
      calls.push("move");
      return null;
    });

    moveSession("t1", 500, true);
    expect(useAppStore.getState().threads.t1?.position).toBe(500);
    expect(useAppStore.getState().threads.t1?.pinnedAt).not.toBeNull();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["pin", "move"]);
    expect(host.triageThread).toHaveBeenCalledWith("t1", "pin");
    expect(host.moveThread).toHaveBeenCalledWith("t1", 500);

    seed([thread({ id: "t2", position: 100 })]);
    host.moveThread.mockRejectedValueOnce(new Error("disconnected"));
    moveSession("t2", 250);
    expect(useAppStore.getState().threads.t2?.position).toBe(250);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useAppStore.getState().threads.t2?.position).toBe(100);
  });

  it("groups the session menu with close and snooze at the top, followed by naming, pin, conversation, and delete", async () => {
    const entries = buildSessionMenu(thread({ id: "t1", title: "Old title" }), NOW);
    expect(entries.map((entry) => (entry.kind === "separator" ? "---" : entry.id))).toEqual([
      "close",
      "snooze",
      "---",
      "beside",
      "rename",
      "regenerateTitle",
      "---",
      "pin",
      "---",
      "fork",
      "compact",
      "---",
      "delete",
    ]);

    seed([thread({ id: "t1", title: "Old title" })]);
    render(<SessionList />);
    const row = document.querySelector<HTMLElement>('[data-session-id="t1"]')!;
    fireEvent.contextMenu(row);

    expect(screen.queryByRole("menuitem", { name: /Mark (read|unread)/ })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Regenerate title" }));

    await waitFor(() => expect(host.regenerateThreadTitle).toHaveBeenCalledWith("t1"));
    await waitFor(() => expect(useAppStore.getState().threads.t1?.title).toBe("Generated title"));
  });

  it("does not highlight the selected session row on mobile full-page session lists", () => {
    seed([thread({ id: "t1", title: "Mobile row" })]);
    useSelection.setState({ threadId: "t1" });
    render(<SessionList onOpenSession={() => {}} />);

    const row = document.querySelector<HTMLElement>('[data-session-id="t1"]')!;
    expect(row.className).not.toContain("bg-row-active");
  });
});

const DAY_MS = 24 * HOUR;

describe("a session's row", () => {
  it("says a state in words beside the time, and turns the mark of the open session only", () => {
    useAppStore.setState({ threads: { t1: thread({ status: "working", currentStep: "Running the tests" }), t2: thread({ id: "t2", title: "Session two" }), t3: thread({ id: "t3", status: "working" }) } });
    useSelection.setState({ threadId: "t1" });
    render(<SessionList />);
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!;
    expect(row("t1").textContent).toContain("Working");
    expect(row("t1").textContent).toContain("1m");
    expect(row("t1").textContent).not.toContain("Running the tests");
    expect(row("t2").textContent).toContain("1m");
    const turning = (id: string) => row(id).querySelectorAll("svg[class*='animate-[spin']");
    expect(turning("t1")).toHaveLength(1);
    expect(turning("t2")).toHaveLength(0);
    // At work too, but not the one being looked at: it says so without moving.
    expect(row("t3").textContent).toContain("Working");
    expect(turning("t3")).toHaveLength(0);
    expect(row("t1").querySelectorAll(".shimmer")).toHaveLength(1);
    expect(row("t3").querySelectorAll(".shimmer")).toHaveLength(0);
  });

  it("marks a session at work in the sidebar while one of its subagents works", () => {
    seed([
      thread({ id: "parent", title: "Parent", status: "idle" }),
      thread({ id: "child", title: "Child", parentId: "parent", status: "working" }),
    ]);
    useSelection.setState({ threadId: "parent" });
    render(<SessionList />);

    const row = document.querySelector<HTMLElement>('[data-session-id="parent"]')!;
    expect(row.textContent).toContain("Working");
    expect(row.querySelectorAll("svg[class*='animate-[spin']")).toHaveLength(1);
  });

  it("sets an unread session's title apart by weight", () => {
    useAppStore.setState({ threads: { t1: thread({ lastVisitedAt: NOW - HOUR }), t2: thread({ id: "t2", title: "Session two" }) } });
    render(<SessionList />);
    expect(screen.getByText("Session one").className).toContain("font-semibold");
    expect(screen.getByText("Session two").className).not.toContain("font-semibold");
  });
});
