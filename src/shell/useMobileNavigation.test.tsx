import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useMobileNavigation, type MobilePage } from "./useMobileNavigation";

function Harness({ initialPage = "thread", initialOverlay = false }: { initialPage?: MobilePage; initialOverlay?: boolean }) {
  const [page, setPage] = useState<MobilePage>(initialPage);
  const [overlay, setOverlay] = useState(initialOverlay);
  const { swipeX, goToSessions, dismissOverlay, swipeHandlers } = useMobileNavigation({
    narrow: true,
    mobilePage: page,
    setMobilePage: setPage,
    hasOverlay: overlay,
    closeOverlay: () => setOverlay(false),
  });

  return (
    <div data-testid="surface" data-page={page} data-overlay={String(overlay)} data-swipe={swipeX} {...swipeHandlers}>
      <button type="button" onClick={() => setPage("thread")}>
        open-thread
      </button>
      <button type="button" onClick={goToSessions}>
        back-sessions
      </button>
      <button type="button" onClick={() => setOverlay(true)}>
        open-overlay
      </button>
      <button type="button" onClick={dismissOverlay}>
        dismiss-overlay
      </button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("useMobileNavigation", () => {
  it("steps back from overlay, then from thread to sessions on popstate", () => {
    render(<Harness initialPage="thread" initialOverlay={false} />);
    const surface = screen.getByTestId("surface");
    expect(surface.dataset.page).toBe("thread");

    fireEvent.click(screen.getByText("open-overlay"));
    expect(surface.dataset.overlay).toBe("true");

    // First back press dismisses the overlay, keeping the thread open.
    fireEvent(window, new PopStateEvent("popstate"));
    expect(surface.dataset.overlay).toBe("false");
    expect(surface.dataset.page).toBe("thread");

    // Second back press returns to the session list.
    fireEvent(window, new PopStateEvent("popstate"));
    expect(surface.dataset.page).toBe("sessions");
  });

  it("navigates back to sessions on a left-edge horizontal swipe", () => {
    render(<Harness initialPage="thread" />);
    const surface = screen.getByTestId("surface");

    fireEvent.touchStart(surface, { touches: [{ clientX: 12, clientY: 200 }] });
    fireEvent.touchMove(surface, { touches: [{ clientX: 110, clientY: 204 }] });
    expect(Number(surface.dataset.swipe)).toBeGreaterThan(0);
    fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 110, clientY: 204 }] });

    expect(surface.dataset.page).toBe("sessions");
    expect(surface.dataset.swipe).toBe("0");
  });

  it("ignores swipes that do not start near the left edge", () => {
    render(<Harness initialPage="thread" />);
    const surface = screen.getByTestId("surface");

    fireEvent.touchStart(surface, { touches: [{ clientX: 140, clientY: 200 }] });
    fireEvent.touchMove(surface, { touches: [{ clientX: 260, clientY: 200 }] });
    fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 260, clientY: 200 }] });

    expect(surface.dataset.page).toBe("thread");
  });

  it("keeps the thread open when dismissing an overlay triggers an async popstate", () => {
    const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
    try {
      render(<Harness initialPage="thread" />);
      const surface = screen.getByTestId("surface");

      fireEvent.click(screen.getByText("open-overlay"));
      expect(surface.dataset.overlay).toBe("true");

      // Programmatic dismiss calls closeOverlay() and history.back(), whose async popstate must not step back to sessions.
      fireEvent.click(screen.getByText("dismiss-overlay"));
      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(surface.dataset.overlay).toBe("false");
      fireEvent(window, new PopStateEvent("popstate"));
      expect(surface.dataset.page).toBe("thread");
    } finally {
      backSpy.mockRestore();
    }
  });
});
