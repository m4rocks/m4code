import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useAppStore } from "@/runtime/store";

import { ConnectionBanner } from "./ConnectionBanner";

beforeEach(() => {
  vi.useFakeTimers();
  useAppStore.setState({ status: "open" });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ConnectionBanner", () => {
  it("hides brief reconnecting blips during the grace period and shows once it persists", () => {
    useAppStore.setState({ status: "reconnecting" });
    render(<ConnectionBanner />);
    expect(screen.queryByRole("status")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(3900);
    });
    expect(screen.queryByRole("status")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByText(/Reconnecting to the host/)).toBeTruthy();
  });

  it("shows offline status immediately", () => {
    useAppStore.setState({ status: "offline" });
    render(<ConnectionBanner />);
    expect(screen.getByText(/Offline\. Still trying to reach the host/)).toBeTruthy();
  });
});
