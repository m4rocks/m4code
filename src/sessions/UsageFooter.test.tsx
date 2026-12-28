import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { UsageWindow } from "@/protocol/UsageWindow";
import type { Welcome } from "@/protocol/Welcome";
import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";
import { refreshHarnesses } from "@/settings/harness/harnessApi";

import { UsageButton, UsageFooter } from "./UsageFooter";

vi.mock("@/settings/harness/harnessApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/settings/harness/harnessApi")>()),
  refreshHarnesses: vi.fn(async () => {}),
}));

vi.mock("@/settings/harness/HarnessAction", () => ({
  HarnessTerminal: ({
    action,
    hostId,
    onFinished,
  }: {
    action: { harness: string; name: string; kind: string } | null;
    hostId?: string | null;
    onFinished?: () => void;
  }) =>
    action === null ? null : (
      <div data-testid="sign-in-terminal" data-host-id={hostId ?? ""}>
        {`${action.harness}:${action.kind}`}
        <button type="button" onClick={onFinished}>
          finish
        </button>
      </div>
    ),
}));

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
  vi.mocked(refreshHarnesses).mockClear();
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

const line = (name: string) => screen.getByRole("button", { name });
const point = (element: HTMLElement, type: "pointerEnter" | "pointerLeave", pointerType = "mouse") => {
  fireEvent[type](element, { pointerType });
  act(() => void vi.advanceTimersByTime(300));
};

describe("UsageFooter", () => {
  it("gives OpenCode meters only once its Go plan has a reading, the month among them", () => {
    const opencode = { ...claudeHarness(), harness: "opencode" as const, name: "OpenCode" };
    useAppStore.setState({ harnesses: [opencode] });
    const { rerender } = render(<UsageFooter />);
    expect(screen.getByRole("button").getAttribute("aria-label")).toBe("OpenCode usage dashboard");
    const go = (id: string, label: string, usedPct: number) => usageWindow({ harness: "opencode", id: `opencode-go/${id}`, label: `OpenCode Go ${label}`, usedPct });
    act(() => useAppStore.setState({ usage: [go("five_hour", "5-hour", 9), go("seven_day", "7-day", 10), go("subscription_month", "Monthly", 80)] }));
    rerender(<UsageFooter />);
    fireEvent.click(line("OpenCode usage: 80% used"));
    const details = screen.getByRole("dialog").textContent;
    for (const words of ["OpenCode Go", "5-hour: 9% used", "7-day: 10% used", "Monthly: 80% used"]) expect(details).toContain(words);
  });

  it("shows a Vibe plan's month and week, and no row for a window Vibe does not report", () => {
    useAppStore.setState({ harnesses: [{ ...claudeHarness(), harness: "vibe" as const, name: "Mistral Vibe" }] });
    const month = usageWindow({
      harness: "vibe",
      id: "subscription_month",
      label: "Monthly",
      usedPct: 10,
      resetsAt: NOW + 17 * 24 * 60 * MINUTE,
      windowDurationMins: 31 * 24 * 60,
    });
    // The week before its first request: nothing used, and no reset to count down to yet.
    const week = usageWindow({ harness: "vibe", id: "seven_day", label: "7-day", usedPct: 0, resetsAt: null, windowDurationMins: 10_080 });
    useAppStore.setState({ usage: [month, week] });
    render(<UsageFooter />);
    // The month is what stops the plan first; the unstarted week reads as 0% with no countdown.
    fireEvent.click(line("Mistral Vibe usage: 10% used"));
    const details = screen.getByRole("dialog").textContent;
    expect(details).toContain("Monthly: 10% used");
    expect(details).toContain("7-day: 0% used");
    // Vibe reports no 5-hour window, so no row pretends one is missing.
    expect(details).not.toContain("5-hour");
    expect(details).not.toContain("No reading yet");
  });

  it("links a Vibe account without a plan budget to its dashboard", () => {
    // An API-key account reads with the usage capability but no budget, so no windows arrive.
    const openExternal = vi.fn(async () => {});
    const platform = { openExternal } as unknown as Platform;
    useAppStore.setState({ harnesses: [{ ...claudeHarness(), harness: "vibe" as const, name: "Mistral Vibe" }], usage: [] });
    render(
      <PlatformProvider platform={platform}>
        <UsageFooter />
      </PlatformProvider>,
    );
    fireEvent.click(line("Mistral Vibe usage dashboard"));
    expect(openExternal).toHaveBeenCalledWith("https://admin.mistral.ai/subscription");
    expect(screen.queryByRole("button", { name: /Mistral Vibe usage:/ })).toBeNull();
  });

  it("gives an agent without readings the same line, with its mark and a link", () => {
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "vibe", name: "Mistral Vibe", capabilities: [] }, claudeHarness()],
      usage: [usageWindow()],
    });
    render(<UsageFooter />);
    const [first, second] = screen.getAllByRole("button");
    // Bars first, whatever order the agents come in.
    expect(first!.getAttribute("aria-label")).toBe("Claude Code usage: 45% used");
    expect(second!.getAttribute("aria-label")).toBe("Mistral Vibe usage dashboard");
    expect(second!.querySelector("svg[aria-label='Mistral Vibe']")).toBeTruthy();
    const columns = (element: Element) => [...element.children].map((child) => child.getAttribute("class"));
    expect(second!.className.split(" ")).toEqual(expect.arrayContaining(["px-2.5", "gap-2", "h-6"]));
    expect(columns(second!).slice(1)).toEqual(columns(first!).slice(1));
  });

  it("folds the agents with nothing to say behind one line, and none on a phone's sheet", () => {
    const agent = (harness: HarnessInfo["harness"], name: string): HarnessInfo => ({ ...claudeHarness(), harness, name });
    useAppStore.setState({
      harnesses: [agent("opencode", "OpenCode"), claudeHarness(), agent("codex", "Codex"), { ...agent("antigravity", "Antigravity"), signedOut: true }],
      usage: [usageWindow()],
    });
    const labels = () => screen.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent);
    const { unmount } = render(<UsageFooter />);
    const shown = ["Claude Code usage: 45% used", "Antigravity signed out: sign in", "More agents2"];
    expect(labels()).toEqual(shown);
    fireEvent.click(line("More agents 2"));
    expect(labels()).toEqual([...shown, "Codex usage: no reading yet", "OpenCode usage dashboard"]);
    fireEvent.click(line("More agents 2"));
    expect(labels()).toEqual(shown);

    // The first reading brings an agent out, and a line left alone is not folded.
    act(() => useAppStore.setState({ usage: [usageWindow(), usageWindow({ harness: "codex", usedPct: 3 })] }));
    expect(labels()).toEqual(["Claude Code usage: 45% used", "Codex usage: 3% used", "Antigravity signed out: sign in", "OpenCode usage dashboard"]);
    unmount();

    useAppStore.setState({ usage: [] });
    const sheet = render(<UsageFooter full />);
    expect(screen.getAllByRole("button")).toHaveLength(4);
    sheet.unmount();
    useAppStore.setState({ harnesses: [agent("opencode", "OpenCode"), claudeHarness()] });
    render(<UsageFooter />);
    expect(labels()).toEqual(["Usage2"]);
  });

  it("shows the window that stops the agent first, and says when a spent one is back", () => {
    useAppStore.setState({ usage: [usageWindow(), usageWindow({ id: "seven_day", label: "7-day", usedPct: 82, windowDurationMins: 10_080 })] });
    const { unmount } = render(<UsageFooter />);
    expect(line("Claude Code usage: 82% used")).toBeTruthy();
    unmount();
    useAppStore.setState({ usage: [usageWindow({ usedPct: 100 })] });
    render(<UsageFooter />);
    expect(screen.getByText("back in 4h")).toBeTruthy();
  });

  it("opens every window's details on hover and closes them again, leaving the keyboard where it was", () => {
    useAppStore.setState({ usage: [usageWindow(), usageWindow({ id: "seven_day", label: "7-day", usedPct: 80, windowDurationMins: 10_080 })] });
    render(<><input aria-label="message" /><UsageFooter /></>);
    screen.getByLabelText("message").focus();
    const claude = line("Claude Code usage: 80% used");
    point(claude, "pointerEnter");
    expect(screen.getByText("5-hour: 45% used")).toBeTruthy();
    expect(screen.getByText("7-day: 80% used")).toBeTruthy();
    expect(screen.getByText("Ahead (+25%)")).toBeTruthy();
    // 98% of the week is gone and 80% used.
    expect(screen.getByText("Under (-18%)")).toBeTruthy();
    expect(screen.getAllByText(/in 4h/)).toHaveLength(2);
    expect(screen.getByText("Updated 2m ago")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("message"));
    point(claude, "pointerLeave");
    expect(screen.queryByText("5-hour: 45% used")).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("message"));
  });

  it("shows one agent's details at a time, and lets a pressed line's go with the pointer", () => {
    useAppStore.setState({
      usage: [usageWindow(), usageWindow({ harness: "codex", usedPct: 30 })],
      harnesses: [claudeHarness(), { ...claudeHarness(), harness: "codex", name: "Codex" }],
    });
    render(<UsageFooter />);
    const claude = line("Claude Code usage: 45% used");
    point(claude, "pointerEnter");
    fireEvent.click(claude, { detail: 1 });
    expect(screen.getByText("5-hour: 45% used")).toBeTruthy();
    point(line("Codex usage: 30% used"), "pointerEnter");
    expect(screen.getByText("5-hour: 30% used")).toBeTruthy();
    expect(screen.queryByText("5-hour: 45% used")).toBeNull();
    fireEvent.click(line("Codex usage: 30% used"), { detail: 1 });
    expect(screen.getByText("5-hour: 30% used")).toBeTruthy();
    point(line("Codex usage: 30% used"), "pointerLeave");
    expect(screen.queryByText("5-hour: 30% used")).toBeNull();
  });

  it("keeps details a key opened, and ignores a finger passing over", () => {
    useAppStore.setState({ usage: [usageWindow()] });
    render(<UsageFooter />);
    const claude = line("Claude Code usage: 45% used");
    point(claude, "pointerEnter", "touch");
    expect(screen.queryByText("5-hour: 45% used")).toBeNull();
    point(claude, "pointerEnter");
    fireEvent.click(claude);
    point(claude, "pointerLeave");
    expect(screen.getByText("5-hour: 45% used")).toBeTruthy();
    fireEvent.click(claude);
    expect(screen.queryByText("5-hour: 45% used")).toBeNull();
  });

  it("opens under a finger and closes under the next one", () => {
    useAppStore.setState({ usage: [usageWindow()] });
    render(<UsageFooter />);
    const claude = line("Claude Code usage: 45% used");
    fireEvent.click(claude, { detail: 1 });
    expect(screen.getByText("5-hour: 45% used")).toBeTruthy();
    fireEvent.click(claude, { detail: 1 });
    expect(screen.queryByText("5-hour: 45% used")).toBeNull();
  });

  it("counts what is left when set to, with the pace mark turned around", () => {
    useAppStore.setState({ usage: [usageWindow()], settings: { usage_display: "left" } });
    render(<UsageFooter />);
    const marks = () => document.querySelectorAll("[style*='left: 80%']");
    // 20% of the window has gone by, so an even pace leaves 80%: on the line itself, and in its details.
    expect(marks()).toHaveLength(1);
    fireEvent.click(line("Claude Code usage: 55% left"));
    expect(marks()).toHaveLength(2);
  });

  it("marks the pace of the window the line shows", () => {
    // The week is 80% used and half gone; the 5-hour window, 20% gone, is not what will stop it first.
    useAppStore.setState({ usage: [usageWindow(), usageWindow({ id: "seven_day", label: "7-day", usedPct: 80, windowDurationMins: 10_080, resetsAt: NOW + 5_040 * MINUTE })] });
    render(<UsageFooter />);
    const claude = line("Claude Code usage: 80% used");
    expect(claude.querySelectorAll("[style*='left: 50%']")).toHaveLength(1);
    expect(claude.querySelectorAll("[style*='left: 20%']")).toHaveLength(0);
  });

  it("shows the tightest window across an agent's model groups, not its roomiest group", () => {
    const antigravity = (id: string, label: string, usedPct: number, over: Partial<UsageWindow> = {}) =>
      usageWindow({ harness: "antigravity", id, label, usedPct, ...over });
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "antigravity", name: "Antigravity" }],
      usage: [
        antigravity("claude-and-gpt-models-five_hour", "Claude and GPT models 5-hour", 0),
        antigravity("claude-and-gpt-models-seven_day", "Claude and GPT models 7-day", 10, { windowDurationMins: 10_080 }),
        antigravity("gemini-models-five_hour", "Gemini Models 5-hour", 99, { resetsAt: NOW + 91 * MINUTE }),
        antigravity("gemini-models-seven_day", "Gemini Models 7-day", 26, { windowDurationMins: 10_080 }),
      ],
    });
    render(<UsageFooter />);
    const antigravityLine = line("Antigravity usage: 99% used");
    expect(antigravityLine).toBeTruthy();
    fireEvent.click(antigravityLine);
    expect(screen.getByText("5-hour: 99% used")).toBeTruthy();
    expect(screen.getByText("5-hour: 0% used")).toBeTruthy();
    expect(screen.getByText("7-day: 10% used")).toBeTruthy();
  });

  it("warns on the phone's button from the tightest window across an agent's model groups", () => {
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "antigravity", name: "Antigravity" }],
      usage: [
        usageWindow({ harness: "antigravity", id: "claude-and-gpt-models-seven_day", label: "Claude and GPT models 7-day", usedPct: 10 }),
        usageWindow({ harness: "antigravity", id: "gemini-models-five_hour", label: "Gemini Models 5-hour", usedPct: 99 }),
      ],
    });
    render(<UsageButton />);
    expect(line("Usage limits, running low")).toBeTruthy();
  });

  it("shows only the model group chosen for an agent, even when another group runs out", () => {
    const antigravity = (id: string, label: string, usedPct: number) =>
      usageWindow({ harness: "antigravity", id, label, usedPct });
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "antigravity", name: "Antigravity" }],
      settings: { usage_groups: { antigravity: "gemini-models" } },
      usage: [
        antigravity("claude-and-gpt-models-five_hour", "Claude and GPT models 5-hour", 100),
        antigravity("claude-and-gpt-models-seven_day", "Claude and GPT models 7-day", 100),
        antigravity("gemini-models-five_hour", "Gemini Models 5-hour", 99),
        antigravity("gemini-models-seven_day", "Gemini Models 7-day", 26),
      ],
    });
    render(<UsageFooter />);
    const antigravityLine = line("Antigravity usage: 99% used");
    expect(antigravityLine).toBeTruthy();
    fireEvent.click(antigravityLine);
    expect(screen.getByText("Gemini Models")).toBeTruthy();
    expect(screen.queryByText("Claude and GPT models")).toBeNull();
    expect(screen.getByText("5-hour: 99% used")).toBeTruthy();
    expect(screen.queryByText("5-hour: 100% used")).toBeNull();
  });

  it("warns on the phone's button from the chosen model group only", () => {
    const antigravity = (id: string, label: string, usedPct: number) =>
      usageWindow({ harness: "antigravity", id, label, usedPct });
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "antigravity", name: "Antigravity" }],
      settings: { usage_groups: { antigravity: "gemini-models" } },
      usage: [
        antigravity("claude-and-gpt-models-five_hour", "Claude and GPT models 5-hour", 100),
        antigravity("gemini-models-five_hour", "Gemini Models 5-hour", 40),
      ],
    });
    const { unmount } = render(<UsageButton />);
    expect(line("Usage limits")).toBeTruthy();
    unmount();
    useAppStore.setState({ settings: { usage_groups: { antigravity: "claude-and-gpt-models" } } });
    render(<UsageButton />);
    expect(line("Usage limits, running low")).toBeTruthy();
  });

  it("warns on the phone's button from 70%", () => {
    useAppStore.setState({ usage: [usageWindow({ usedPct: 69 })] });
    const { unmount } = render(<UsageButton />);
    expect(line("Usage limits")).toBeTruthy();
    unmount();
    useAppStore.setState({ usage: [usageWindow({ usedPct: 70 })] });
    render(<UsageButton />);
    expect(line("Usage limits, running low")).toBeTruthy();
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
        machine: null,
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
    fireEvent.click(screen.getByRole("button", { name: "Claude Code usage: 45% used" }));

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Usage device" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: /Desktop/ }));

    expect(screen.getByLabelText("Claude Code usage: 70% used")).toBeTruthy();
    expect(screen.queryByLabelText("Claude Code usage: 45% used")).toBeNull();
  });

  it("gives a signed-out agent a warning line with a sign-in affordance, even with no usage or dashboard", () => {
    // Codex has no dashboard link, and without the usage capability it would have no line at all.
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "codex", name: "Codex", capabilities: [], signedOut: true }],
      usage: [],
    });
    render(<UsageFooter />);
    const signedOut = line("Codex signed out: sign in");
    expect(signedOut.textContent).toContain("Signed out");
    expect(signedOut.className).toContain("text-warning");
    // Its mark, and the sign-in icon the line ends with, like the dashboard line's link icon.
    expect(signedOut.querySelector("svg[aria-label='Codex']")).toBeTruthy();
    expect(signedOut.querySelector("svg[aria-hidden]")).toBeTruthy();
  });

  it("replaces a signed-out agent's meter with its sign-in line", () => {
    useAppStore.setState({ harnesses: [{ ...claudeHarness(), signedOut: true }], usage: [usageWindow()] });
    render(<UsageFooter />);
    expect(line("Claude Code signed out: sign in")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Claude Code usage:/ })).toBeNull();
  });

  it("keeps the sign-in terminal mounted when a finished sign-in clears the agent's line", () => {
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "codex", name: "Codex", capabilities: [], signedOut: true }],
      usage: [],
    });
    render(<UsageFooter />);
    fireEvent.click(line("Codex signed out: sign in"));
    expect(screen.getByTestId("sign-in-terminal").textContent).toContain("codex:signIn");
    // The host republishes the agent signed in; with no usage and no dashboard its line was the footer's only one.
    act(() =>
      useAppStore.setState({ harnesses: [{ ...claudeHarness(), harness: "codex", name: "Codex", capabilities: [] }] }),
    );
    expect(screen.queryByRole("button", { name: "Codex signed out: sign in" })).toBeNull();
    expect(screen.getByTestId("sign-in-terminal")).toBeTruthy();
  });

  it("opens the sign-in terminal on the shown device and refreshes that device when it finishes", () => {
    const welcomeFor = (id: string, name: string, signedOut: boolean): Welcome => ({
      host: {
        environmentId: id,
        hostName: name,
        address: null,
        protocolVersion: 2,
        version: "test",
        capabilities: [],
        pairingOpen: false,
        machine: null,
      },
      home: "/tmp",
      projects: [],
      threads: [],
      harnesses: [{ ...claudeHarness(), harness: "codex", name: "Codex", capabilities: [], signedOut }],
      usage: [],
      settings: {},
      peers: [],
      seq: 0,
    });
    const store = useAppStore.getState();
    useAppStore.setState({ environments: {}, primaryHostId: null });
    store.applyEnvironmentWelcome("env-a", welcomeFor("env-a", "Laptop", false), { isLocal: false });
    store.applyEnvironmentWelcome("env-b", welcomeFor("env-b", "Desktop", true), { isLocal: false });
    store.setEnvironmentStatus("env-a", "open");
    store.setEnvironmentStatus("env-b", "open");
    useAppStore.setState({ usageHostId: "env-b" });

    render(<UsageFooter />);
    fireEvent.click(line("Codex signed out: sign in"));
    const terminal = screen.getByTestId("sign-in-terminal");
    expect(terminal.getAttribute("data-host-id")).toBe("env-b");
    fireEvent.click(screen.getByRole("button", { name: "finish" }));
    expect(vi.mocked(refreshHarnesses)).toHaveBeenCalledWith("env-b");
  });

  it("opens the sign-in terminal from the phone's sheet, owned outside its popover", () => {
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "codex", name: "Codex", capabilities: [], signedOut: true }],
      usage: [],
    });
    render(<UsageButton />);
    fireEvent.click(line("Usage limits, an agent is signed out"));
    fireEvent.click(line("Codex signed out: sign in"));
    expect(screen.getByTestId("sign-in-terminal")).toBeTruthy();
  });

  it("colours and labels the phone's button when any agent is signed out", () => {
    useAppStore.setState({
      harnesses: [{ ...claudeHarness(), harness: "codex", name: "Codex", capabilities: [], signedOut: true }],
      usage: [],
    });
    const { unmount } = render(<UsageButton />);
    expect(line("Usage limits, an agent is signed out").className).toContain("text-warning");
    unmount();
    useAppStore.setState({ harnesses: [claudeHarness()], usage: [usageWindow({ usedPct: 10 })] });
    render(<UsageButton />);
    expect(line("Usage limits")).toBeTruthy();
  });
});
