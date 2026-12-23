import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useMobileNavigation, type MobilePage } from "./useMobileNavigation";

function Harness({ initialPage = "thread", initialOverlay = false }: { initialPage?: MobilePage; initialOverlay?: boolean }) {
  const [page, setPage] = useState<MobilePage>(initialPage);
  const [overlay, setOverlay] = useState(initialOverlay);
  const { goToSessions } = useMobileNavigation({
    narrow: true,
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

  it("leaves no history entry behind when the overlay closes by itself", () => {
    const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
    try {
      render(<Harness initialPage="thread" />);
      fireEvent.click(screen.getByText("open-overlay"));
      fireEvent(window, new PopStateEvent("popstate"));
      // A back gesture already took the entry; taking another would leave the thread.
      expect(backSpy).not.toHaveBeenCalled();

      fireEvent.click(screen.getByText("open-overlay"));
      fireEvent.click(screen.getByText("dismiss-overlay"));
      expect(backSpy).toHaveBeenCalledTimes(1);
    } finally {
      backSpy.mockRestore();
    }
  });

  it("keeps the thread open when dismissing an overlay triggers an async popstate", () => {
    const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
    try {
      render(<Harness initialPage="thread" />);
      const surface = screen.getByTestId("surface");

      fireEvent.click(screen.getByText("open-overlay"));
      expect(surface.dataset.overlay).toBe("true");

      // Closing it by any means calls history.back(), whose async popstate must not step back to sessions.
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
