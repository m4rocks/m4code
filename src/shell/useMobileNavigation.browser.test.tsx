import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { BackStepsEnabled, pushHistoryEntry, useBackCloses } from "@/lib/backEntries";

import { useShellLayout } from "./layout";
import { SplitPaneRoot } from "./SplitPane";
import { useMobileNavigation, type MobilePage } from "./useMobileNavigation";

vi.mock("@/subagent/SubagentPane", () => ({
  SubagentPane: ({ threadId }: { threadId: string }) => <div>{threadId}</div>,
}));

function Harness({ narrow = true }: { narrow?: boolean }) {
  const [page, setPage] = useState<MobilePage>("thread");
  const [overlay, setOverlay] = useState(false);
  const [detail, setDetail] = useState(false);
  useBackCloses(overlay && detail, () => setDetail(false));
  const { goToSessions } = useMobileNavigation({
    narrow,
    mobilePage: page,
    setMobilePage: setPage,
    hasOverlay: overlay,
    closeOverlay: () => setOverlay(false),
  });

  return (
    <div data-testid="surface" data-page={page} data-overlay={String(overlay)}>
      <button type="button" onClick={() => setPage("thread")}>
        open-thread
      </button>
      <button type="button" onClick={() => { setOverlay(true); setDetail(true); }}>
        {detail ? "detail" : "open-detail"}
      </button>
      <button type="button" onClick={goToSessions}>
        back-sessions
      </button>
      <button type="button" onClick={() => setOverlay(true)}>
        open-overlay
      </button>
      <button type="button" onClick={() => setOverlay(false)}>
        dismiss-overlay
      </button>
    </div>
  );
}

afterEach(() => {
  history.replaceState(null, "", "/");
  cleanup();
  vi.restoreAllMocks();
});

describe("useMobileNavigation", () => {
  it("walks back through a detail and pane opened together, then forward to the conversation", async () => {
    render(<Harness />);
    const surface = screen.getByTestId("surface");
    fireEvent.click(screen.getByText("open-detail"));
    expect(screen.getByText("detail")).toBeDefined();
    history.back();
    await screen.findByText("open-detail");
    expect(surface.dataset.overlay).toBe("true");
    history.back();
    await waitFor(() => expect(surface.dataset.overlay).toBe("false"));
    expect(surface.dataset.page).toBe("thread");
    history.back();
    await waitFor(() => expect(surface.dataset.page).toBe("sessions"));
    history.forward();
    await waitFor(() => expect(surface.dataset.page).toBe("thread"));
  });

  it("removes a self-dismissed overlay exactly once without stepping out of the thread", async () => {
    const back = vi.spyOn(history, "back");
    render(<Harness />);
    const surface = screen.getByTestId("surface");
    const thread = history.state;
    fireEvent.click(screen.getByText("open-overlay"));
    history.back();
    await waitFor(() => expect(surface.dataset.overlay).toBe("false"));
    expect(back).toHaveBeenCalledTimes(1);
    expect(history.state).toEqual(thread);

    fireEvent.click(screen.getByText("open-overlay"));
    fireEvent.click(screen.getByText("dismiss-overlay"));
    expect(surface.dataset.overlay).toBe("false");
    await waitFor(() => expect(history.state).toEqual(thread));
    expect(back).toHaveBeenCalledTimes(2);
    expect(surface.dataset.page).toBe("thread");
    history.back();
    await waitFor(() => expect(surface.dataset.page).toBe("sessions"));
  });

  it("clears a hidden detail and its pane without leaving an extra Back step", async () => {
    const view = (enabled: boolean) => <BackStepsEnabled value={enabled}><Harness /></BackStepsEnabled>;
    const mounted = render(view(true));
    const thread = history.state;
    fireEvent.click(screen.getByText("open-detail"));
    mounted.rerender(view(false));
    fireEvent.click(screen.getByText("dismiss-overlay"));
    await waitFor(() => expect(history.state).toEqual(thread));
    fireEvent.click(screen.getByText("back-sessions"));
    await waitFor(() => expect(history.state).toBeNull());
    mounted.rerender(view(true));
    fireEvent.click(screen.getByText("open-thread"));
    history.back();
    await waitFor(() => expect(screen.getByTestId("surface").dataset.page).toBe("sessions"));
  });

  it("returns from a nested subagent to its parent on a phone", async () => {
    await page.viewport(390, 844);
    try {
      useShellLayout.setState({ split: { kind: "subagent", threadId: "parent" } });
      render(<SplitPaneRoot />);
      await screen.findByText("parent", {}, { timeout: 10_000 });
      act(() => useShellLayout.setState({ split: { kind: "subagent", threadId: "child" } }));
      await screen.findByText("child", {}, { timeout: 10_000 });
      history.back();
      await screen.findByText("parent", {}, { timeout: 10_000 });
      expect(history.state).toBeNull();
    } finally {
      cleanup();
      useShellLayout.setState({ split: null });
      await page.viewport(1280, 860);
    }
  });

  it("keeps the thread and its Forward history across a change in orientation", async () => {
    const view = render(<Harness />);
    const thread = history.state;
    pushHistoryEntry({ m4codeSettings: "list" });
    const list = history.state;
    history.back();
    await waitFor(() => expect(history.state).toEqual(thread));
    const back = vi.spyOn(history, "back");
    view.rerender(<Harness narrow={false} />);
    await new Promise((resolve) => window.setTimeout(resolve));
    expect(back).not.toHaveBeenCalled();
    view.rerender(<Harness />);
    history.forward();
    await waitFor(() => expect(history.state).toEqual(list));
  });

  it("leaves the thread in place when navigating Settings in either direction", async () => {
    render(<Harness />);
    const surface = screen.getByTestId("surface");
    const thread = history.state;
    pushHistoryEntry({ m4codeSettings: "list" });
    const list = history.state;
    pushHistoryEntry({ m4codeSettings: "page" });
    history.back();
    await waitFor(() => expect(history.state).toEqual(list));
    history.back();
    await waitFor(() => expect(history.state).toEqual(thread));
    history.forward();
    await waitFor(() => expect(history.state).toEqual(list));
    expect(surface.dataset.page).toBe("thread");
    history.back();
    await waitFor(() => expect(history.state).toEqual(thread));
    fireEvent.click(screen.getByText("back-sessions"));
    await waitFor(() => expect(history.state).toBeNull());
    expect(surface.dataset.page).toBe("sessions");
  });
});
