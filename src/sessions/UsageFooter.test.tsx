import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { UsageWindow } from "@/protocol/UsageWindow";
import type { Welcome } from "@/protocol/Welcome";
import { useAppStore } from "@/runtime/store";

import { useShellLayout } from "@/shell/layout";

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
  useShellLayout.setState({ usageOpen: true });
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
  useAppStore.setState({ environments: {}, primaryHostId: null, usageHostId: null });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("UsageFooter", () => {
  it.each([true, false])("links both dashboard-only agents when usageOpen is %s", (usageOpen) => {
    useShellLayout.setState({ usageOpen });
    useAppStore.setState({ harnesses: [
      { ...claudeHarness(), harness: "vibe", name: "Mistral Vibe", capabilities: [] },
      { ...claudeHarness(), harness: "opencode", name: "OpenCode", capabilities: [] },
    ] });
    render(<UsageFooter />);
    for (const name of ["Mistral Vibe", "OpenCode"]) {
      expect(screen.getByRole("button", { name: `${name} usage dashboard` })).toBeTruthy();
    }
  });

  it("folds to each agent's tightest window, and unfolds from its line", () => {
    useShellLayout.setState({ usageOpen: false });
    useAppStore.setState({ usage: [
      usageWindow({ id: "five_hour", usedPct: 45 }),
      usageWindow({ id: "seven_day", label: "7-day", usedPct: 82, windowDurationMins: 10_080 }),
    ] });
    render(<UsageFooter />);
    expect(screen.queryByLabelText(/5-hour/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Claude Code usage: 82% used/ }));
    expect(screen.getByLabelText(/Claude Code 5-hour: 45% used/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.queryByLabelText(/5-hour/)).toBeNull();
  });

  it("says when a spent window is back", () => {
    useShellLayout.setState({ usageOpen: false });
    useAppStore.setState({ usage: [usageWindow({ usedPct: 100 })] });
    render(<UsageFooter />);
    expect(screen.getByText("back in 4h")).toBeTruthy();
  });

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

  it("shows every row on a touch screen, each one target showing both windows, with nothing to fold", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    useAppStore.setState({
      usage: [
        usageWindow(),
        usageWindow({ id: "seven_day", label: "7-day", usedPct: 80, resetsAt: NOW + 3 * 24 * 60 * MINUTE, windowDurationMins: 7 * 24 * 60 }),
      ],
    });
    render(<UsageFooter />);

    expect(screen.getByRole("button", { name: /Refresh usage limits/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show usage limits/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Hide usage limits/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Claude Code 5-hour: 45% used.*7-day: 80% used/ }));
    expect(screen.getByText("45% (55% left)")).toBeTruthy();
    expect(screen.getByText("80% (20% left)")).toBeTruthy();
    expect(screen.getByText("Ahead (+25%)")).toBeTruthy();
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

  it("switches visible usage between two connected environments", () => {
    const welcomeFor = (id: string, name: string, usedPct: number): Welcome => ({
      host: {
        environmentId: id,
        hostName: name,
        address: null,
        protocolVersion: 2,
        version: "test",
        capabilities: [],
        pairingOpen: false,
      },
      home: "/tmp",
      projects: [],
      threads: [],
      harnesses: [claudeHarness()],
      usage: [usageWindow({ usedPct })],
      settings: {},
      peers: [],
      seq: 0,
    });
    const store = useAppStore.getState();
    useAppStore.setState({ environments: {}, primaryHostId: null });
    store.applyEnvironmentWelcome("env-a", welcomeFor("env-a", "Laptop", 45), { isLocal: false });
    store.applyEnvironmentWelcome("env-b", welcomeFor("env-b", "Desktop", 70), { isLocal: false });
    store.setEnvironmentStatus("env-a", "open");
    store.setEnvironmentStatus("env-b", "open");

    render(<UsageFooter />);
    expect(screen.getByLabelText(/Claude Code 5-hour: 45% used/)).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Usage device" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: /Desktop/ }));

    expect(screen.getByLabelText(/Claude Code 5-hour: 70% used/)).toBeTruthy();
    expect(screen.queryByLabelText(/Claude Code 5-hour: 45% used/)).toBeNull();
  });
});
