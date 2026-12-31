import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";

import { SessionsSection } from "./SessionsSection";

const sonner = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));

vi.mock("sonner", () => ({ toast: sonner.toast }));

/** A host-side count the test can drain: a dry run reports it, a real run takes the named sessions with it. */
function mockOldThreads(eligible: number, deletedIds: readonly string[] = []) {
  let count = eligible;
  return vi.spyOn(api, "deleteOldThreads").mockImplementation((_olderThanDays, dryRun) => {
    if (dryRun) return Promise.resolve({ count, deleted: [] });
    const deleted = [...deletedIds];
    count = Math.max(0, count - deleted.length);
    return Promise.resolve({ count: deleted.length, deleted });
  });
}

function thread(id: string): ThreadSummary {
  return {
    id,
    projectId: null,
    cwd: "/tmp",
    title: id,
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "stopped",
    statusReason: null,
    createdAt: 1,
    lastActivity: 1,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: 1,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    position: null,
    native: false,
  };
}

function renderSection() {
  useAppStore.setState({ settings: {}, harnesses: [], threads: {}, threadHosts: {}, primaryHostId: "host-a" });
  return render(<SessionsSection />);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sonner.toast.success.mockClear();
  sonner.toast.error.mockClear();
  sonner.toast.warning.mockClear();
  sonner.toast.info.mockClear();
  useAppStore.setState({ settings: null, harnesses: [], threads: {}, threadHosts: {}, primaryHostId: null });
});

describe("SessionsSection delete old closed sessions", () => {
  it("renders the row in Closing and disables the button when none are eligible", async () => {
    const spy = mockOldThreads(0);

    renderSection();

    expect(screen.getByRole("heading", { name: "Closing" })).toBeDefined();
    expect(screen.getByText("Delete old closed sessions")).toBeDefined();
    expect(await screen.findByText("No closed sessions older than 30 days.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Delete old sessions" })).toHaveProperty("disabled", true);
    expect(spy).toHaveBeenCalledWith(30, true, "host-a");
  });

  it("enables over zero, asks first, and only deletes after confirming", async () => {
    const spy = mockOldThreads(2, ["old-1", "old-2"]);
    renderSection();
    useAppStore.setState({
      threads: { "old-1": thread("old-1"), "old-2": thread("old-2"), keep: thread("keep") },
      threadHosts: { "old-1": "host-a", "old-2": "host-a", keep: "host-a" },
    });

    expect(await screen.findByText("2 closed sessions are older than 30 days.")).toBeDefined();
    const trigger = screen.getByRole("button", { name: "Delete 2 sessions" });
    expect(trigger).not.toHaveProperty("disabled", true);

    fireEvent.click(trigger);
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText(/Permanently delete 2 closed sessions older than 30 days/)).toBeDefined();
    expect(spy.mock.calls.filter(([, dryRun]) => dryRun === false)).toEqual([]);

    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(spy.mock.calls.filter(([, dryRun]) => dryRun === false)).toEqual([]);
    expect(useAppStore.getState().threads["old-1"]).toBeDefined();

    fireEvent.click(trigger);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete 2 sessions" }));

    await waitFor(() => expect(spy).toHaveBeenCalledWith(30, false, "host-a"));
    expect(await screen.findByText("No closed sessions older than 30 days.")).toBeDefined();
    expect(sonner.toast.success).toHaveBeenCalledWith("Deleted 2 old closed sessions");
    expect(useAppStore.getState().threads["old-1"]).toBeUndefined();
    expect(useAppStore.getState().threads["old-2"]).toBeUndefined();
    expect(useAppStore.getState().threads["keep"]).toBeDefined();
  });

  it("falls back to the plain description and reports why the count cannot be read", async () => {
    const spy = vi.spyOn(api, "deleteOldThreads").mockRejectedValue(new Error("host gone"));

    renderSection();

    expect(
      await screen.findByText("Permanently delete closed sessions older than 30 days (including their subagents and history)."),
    ).toBeDefined();
    await waitFor(() => expect(spy).toHaveBeenCalledWith(30, true, "host-a"));
    const retry = screen.getByRole("button", { name: "Delete old sessions" });
    expect(retry).not.toHaveProperty("disabled", true);
    fireEvent.click(retry);
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(sonner.toast.error).toHaveBeenCalledWith("Could not check for old closed sessions", {
      description: "The session count is unavailable right now. Try again.",
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("removes only the deleted sessions owned by the target host", async () => {
    mockOldThreads(1, ["shared"]);
    renderSection();
    useAppStore.setState({
      threads: { shared: thread("shared") },
      threadHosts: { shared: "host-b" },
    });

    expect(await screen.findByText("1 closed session is older than 30 days.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Delete 1 session" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete 1 session" }));

    await waitFor(() => expect(sonner.toast.success).toHaveBeenCalledWith("Deleted 1 old closed session"));
    // The live session on host-b shares the deleted id; host-a's removal must not take it off the list.
    expect(useAppStore.getState().threads["shared"]).toBeDefined();
    expect(useAppStore.getState().threadHosts["shared"]).toBe("host-b");
  });

  it("warns when fewer sessions were deleted than the dialog confirmed", async () => {
    mockOldThreads(2, ["old-1"]);
    renderSection();
    useAppStore.setState({
      threads: { "old-1": thread("old-1") },
      threadHosts: { "old-1": "host-a" },
    });

    expect(await screen.findByText("2 closed sessions are older than 30 days.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Delete 2 sessions" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete 2 sessions" }));

    await waitFor(() =>
      expect(sonner.toast.warning).toHaveBeenCalledWith("Deleted 1 of 2; 1 could not be stopped"),
    );
    expect(sonner.toast.success).not.toHaveBeenCalledWith("Deleted 2 old closed sessions");
    expect(useAppStore.getState().threads["old-1"]).toBeUndefined();
  });

  it("keeps the confirmed count fixed in an open dialog when a background recount answers", async () => {
    let count = 2;
    vi.spyOn(api, "deleteOldThreads").mockImplementation((_olderThanDays, dryRun) =>
      Promise.resolve(dryRun ? { count, deleted: [] } : { count: 0, deleted: [] }),
    );
    renderSection();

    expect(await screen.findByText("2 closed sessions are older than 30 days.")).toBeDefined();
    const trigger = screen.getByRole("button", { name: "Delete 2 sessions" });
    fireEvent.click(trigger);
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText(/Permanently delete 2 closed sessions older than 30 days/)).toBeDefined();

    count = 5;
    fireEvent.focus(trigger);
    expect(await screen.findByText("5 closed sessions are older than 30 days.")).toBeDefined();
    expect(dialog.getByText(/Permanently delete 2 closed sessions older than 30 days/)).toBeDefined();
    expect(dialog.getByRole("button", { name: "Delete 2 sessions" })).toBeDefined();
  });
});
