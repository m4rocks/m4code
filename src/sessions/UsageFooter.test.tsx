import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { UsageWindow } from "@/protocol/UsageWindow";
import { useAppStore } from "@/runtime/store";

import { UsageFooter } from "./UsageFooter";

const MINUTE = 60_000;
const NOW = new Date(2026, 11, 14, 12, 0, 0).getTime();

function claudeHarness(): HarnessInfo {
  return {
    harness: "claude",
    name: "Claude Code",
    enabled: true,
    problem: null,
    models: [],
    efforts: [],
    permissions: [],
    capabilities: ["usage"],
    steering: "active",
    steeringInterruptsTools: false,
    steeringAcceptsAttachments: true,
    commands: [],
  };
}

function usageWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    harness: "claude",
    id: "five_hour",
    label: "5-hour",
    usedPct: 45,
    resetsAt: NOW + 240 * MINUTE, // 1h elapsed of 5h -> 20% elapsed, 80% left
    windowDurationMins: 300,
    checkedAt: NOW - 2 * MINUTE,
    pace: { kind: "ahead", points: 25 },
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  useAppStore.setState({
    harnesses: [claudeHarness()],
    usage: [],
    settings: {},
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("UsageFooter", () => {
  it("draws the pace line at elapsed share in used mode and remaining share in left mode", () => {
    useAppStore.setState({
      usage: [
        usageWindow({ id: "five_hour", label: "5-hour", usedPct: 45, resetsAt: NOW + 240 * MINUTE, windowDurationMins: 300 }),
      ],
    });
    const { container, rerender } = render(<UsageFooter />);

    // 20% elapsed -> pace mark at 20% in used mode.
    const usedMarks = container.querySelectorAll<HTMLElement>("[style*='left: 20%']");
    expect(usedMarks).toHaveLength(1);

    // Switch to remaining ("left") mode -> pace mark moves to 80%.
    useAppStore.setState({ settings: { usage_display: "left" } });
    rerender(<UsageFooter />);
    const leftMarks = container.querySelectorAll<HTMLElement>("[style*='left: 80%']");
    expect(leftMarks).toHaveLength(1);
  });

  it("opens a hover popover with pacing and reset details on focus", async () => {
    useAppStore.setState({
      usage: [
        usageWindow({ id: "five_hour", label: "5-hour", usedPct: 45, resetsAt: NOW + 240 * MINUTE, windowDurationMins: 300 }),
      ],
    });
    render(<UsageFooter />);

    const bar = screen.getByLabelText(/Claude Code 5-hour: 45% used/);
    act(() => {
      fireEvent.focus(bar);
      vi.advanceTimersByTime(200);
    });

    expect(screen.getByText("45% (55% left)")).toBeTruthy();
    expect(screen.getByText("Ahead (+25%)")).toBeTruthy();
    expect(screen.getByText("20% used by now")).toBeTruthy();
    expect(screen.getByText(/in 4h/)).toBeTruthy();
    expect(screen.getByText("2m ago")).toBeTruthy();
    expect(screen.queryByText("The line marks even spending across the window.")).toBeNull();
    const content = document.querySelector<HTMLElement>("[data-slot='hover-card-content']");
    expect(content?.className).toContain("select-none!");
  });

  it("shows a clean popover for a window with no reading yet", () => {
    useAppStore.setState({ usage: [] });
    render(<UsageFooter />);

    const bar = screen.getByLabelText("Claude Code 7-day: no reading yet");
    act(() => {
      fireEvent.focus(bar);
      vi.advanceTimersByTime(200);
    });

    expect(screen.getByText("No reading yet.")).toBeTruthy();
  });
});
