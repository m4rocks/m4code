import "@/ui/theme.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { FindBar } from "@/chat/find/FindBar";
import { useFind } from "@/chat/find/useFind";
import { SubagentNoticeGroup } from "@/chat/timeline/SubagentNoticeGroup";
import type { Entry } from "@/protocol/Entry";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ToolCall } from "@/protocol/ToolCall";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { Composer } from "./Composer";

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  useFind.setState({ open: false, query: "", cursor: 0, count: 0 });
  useShellLayout.setState({ split: null });
  useAppStore.setState({
    threads: {},
    details: {},
    projects: [],
    harnesses: [],
    environments: {},
    threadHosts: {},
    primaryHostId: null,
  });
  localStorage.clear();
});

const project = { id: "p1", name: "One", path: "/work/one", branch: null, remote: null, trusted: true, addedAt: 1 };

const harnessInfo = {
  harness: "claude" as const,
  name: "Claude Code",
  enabled: true,
  problem: null,
  models: [{ id: "opus", name: "Opus", efforts: [] }],
  efforts: [],
  permissions: ["auto" as const],
  capabilities: [],
  steering: "active" as const,
  steeringInterruptsTools: false,
  steeringAcceptsAttachments: true,
  commands: [],
};

function env(status: "open" | "offline" | "reconnecting") {
  return {
    id: "h1",
    name: "Studio",
    url: "",
    address: null,
    isLocal: true,
    status,
    welcome: null,
    projects: [project],
    threads: {},
    harnesses: [harnessInfo],
    usage: [],
    settings: null,
    peers: [],
  };
}

function summary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "t1",
    projectId: "p1",
    cwd: "/work/one",
    title: "A session",
    harness: "claude",
    model: "opus",
    effort: null,
    permission: "auto",
    status: "stopped",
    statusReason: null,
    createdAt: 0,
    lastActivity: 0,
    lastVisitedAt: null,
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

function threadState(): ThreadState {
  return {
    plan: [],
    commands: [],
    config: [],
    modes: [],
    mode: null,
    cacheUsage: {
      turns: 0,
      input_tokens: 0,
      cached_read_tokens: 0,
      cached_write_tokens: 0,
      output_tokens: 0,
      last_input_tokens: 0,
      last_cached_read_tokens: 0,
      last_cached_write_tokens: 0,
    },
    pending: [],
    queued: [],
    turnStartedAt: null,
    checkpoints: [],
    turns: [],
    configErrors: [],
    attachedGithub: [],
    linkedSessions: [],
  };
}

function seedThread(status: "open" | "offline", overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  const thread = summary(overrides);
  useAppStore.setState({
    threads: { t1: thread },
    details: { t1: { entries: [], state: threadState() } },
    projects: [project],
    harnesses: [harnessInfo],
    environments: { h1: { ...env(status), threads: { t1: thread } } },
    threadHosts: { t1: "h1" },
    primaryHostId: "h1",
  });
  return thread;
}

function setHostStatus(status: "open" | "offline") {
  useAppStore.setState((state) => ({
    environments: { h1: { ...state.environments.h1!, status } },
  }));
}

function renderComposer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Composer threadId="t1" />
    </QueryClientProvider>,
  );
}

const notices = () => [...document.querySelectorAll<HTMLElement>('[data-composer-notices] [role="status"]')];

function accordionAnimation(element: HTMLElement, name: "accordion-down" | "accordion-up"): CSSAnimation {
  const animation = element.getAnimations().find((candidate) => (candidate as CSSAnimation).animationName === name) as
    | CSSAnimation
    | undefined;
  expect(animation, `${name} animation`).toBeDefined();
  return animation!;
}

function sampleHeights(element: HTMLElement, animation: CSSAnimation): { start: number; mid: number; end: number } {
  const task = animation.effect as KeyframeEffect;
  const duration = Number(task.getComputedTiming().duration);
  animation.pause();
  const at = (fraction: number) => {
    animation.currentTime = duration * fraction;
    return element.getBoundingClientRect().height;
  };
  const start = at(0);
  const mid = at(0.5);
  // Just before the end: with fill-mode none the final transform is gone at the exact boundary.
  const end = at(0.99);
  return { start, mid, end };
}

/** Radix suppresses a mount animation until its first frame has passed. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

async function finishClosing(content: HTMLElement, animation: CSSAnimation) {
  const duration = Number((animation.effect as KeyframeEffect).getComputedTiming().duration);
  animation.currentTime = duration;
  animation.play();
  await waitFor(() => expect(content.hidden).toBe(true));
}

describe("composer notices", () => {
  it("animates a notice arriving and a notice leaving, then takes no space", async () => {
    seedThread("open");
    renderComposer();
    expect(notices()).toHaveLength(0);
    expect(document.querySelector<HTMLElement>("[data-composer-notices]")!.getBoundingClientRect().height).toBe(0);

    act(() => setHostStatus("offline"));
    expect(notices()).toHaveLength(1);
    const arriving = notices()[0]!;
    const arrivingContent = arriving.parentElement as HTMLElement;
    expect(arrivingContent.dataset.slot).toBe("collapsible-content");
    expect(arrivingContent.dataset.state).toBe("open");
    const opening = accordionAnimation(arrivingContent, "accordion-down");
    const openingHeights = sampleHeights(arrivingContent, opening);
    expect(openingHeights.start).toBeLessThan(1);
    expect(openingHeights.mid).toBeGreaterThan(1);
    expect(openingHeights.mid).toBeLessThan(openingHeights.end - 1);
    opening.finish();

    act(() => setHostStatus("open"));
    expect(arrivingContent.dataset.state).toBe("closed");
    expect(notices()).toHaveLength(1);
    const leaving = accordionAnimation(arrivingContent, "accordion-up");
    const leavingHeights = sampleHeights(arrivingContent, leaving);
    expect(leavingHeights.start).toBeGreaterThan(1);
    expect(leavingHeights.mid).toBeGreaterThan(1);
    expect(leavingHeights.mid).toBeLessThan(leavingHeights.start - 1);
    expect(leavingHeights.end).toBeLessThan(1);
    await finishClosing(arrivingContent, leaving);

    expect(notices()).toHaveLength(0);
    expect(document.querySelector<HTMLElement>("[data-composer-notices]")!.getBoundingClientRect().height).toBe(0);
  });

  it("shows notices that were there on mount at full height without animating", () => {
    seedThread("offline");
    renderComposer();
    expect(notices()).toHaveLength(1);
    const content = notices()[0]!.parentElement as HTMLElement;
    expect(content.getAnimations()).toHaveLength(0);
    expect(content.getBoundingClientRect().height).toBeGreaterThan(10);
  });

  it("rounds the first visible notice and puts a hairline above the next one", async () => {
    seedThread("offline", { status: "failed", statusReason: "The agent crashed." });
    renderComposer();
    expect(notices()).toHaveLength(2);
    const [first, second] = notices();
    expect(first!.textContent).toContain("The agent crashed.");
    expect(second!.textContent).toContain("Studio");
    const block = document.querySelector<HTMLElement>("[data-composer-notices]")!;
    expect(parseFloat(getComputedStyle(block).borderTopLeftRadius)).toBeGreaterThan(0);
    expect(getComputedStyle(block).overflow).toBe("hidden");
    /** Whether a notice's hairline is inside the block, rather than cut off at its top. */
    const hairline = (notice: HTMLElement) => notice.getBoundingClientRect().top >= block.getBoundingClientRect().top;
    expect(parseFloat(getComputedStyle(second!).borderTopWidth)).toBeGreaterThan(0);
    expect(hairline(first!)).toBe(false);
    expect(hairline(second!)).toBe(true);

    // Once the first notice is gone, the one after it is the top of the block and loses its hairline.
    act(() => {
      useAppStore.setState((state) => ({ threads: { t1: { ...state.threads.t1!, status: "stopped", statusReason: null } } }));
    });
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(hairline(notices()[0]!)).toBe(false);
  });
});

describe("find bar", () => {
  it("grows open and folds closed with height, keeping focus out of the closing bar", async () => {
    const { container } = render(<FindBar />);
    expect(screen.queryByLabelText("Find in session")).toBeNull();
    expect(container.querySelector<HTMLElement>('[data-slot="collapsible-content"]')!.hidden).toBe(true);

    act(() => useFind.getState().openFind());
    const field = screen.getByLabelText("Find in session") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(field));
    const content = field.closest<HTMLElement>('[data-slot="collapsible-content"]')!;
    expect(content.dataset.state).toBe("open");
    const opening = accordionAnimation(content, "accordion-down");
    const openingHeights = sampleHeights(content, opening);
    expect(openingHeights.start).toBeLessThan(1);
    expect(openingHeights.mid).toBeGreaterThan(1);
    expect(openingHeights.mid).toBeLessThan(openingHeights.end - 1);
    opening.finish();

    fireEvent.keyDown(field, { key: "Escape" });
    expect(useFind.getState().open).toBe(false);
    expect(content.dataset.state).toBe("closed");
    expect(content.inert).toBe(true);
    expect(document.activeElement).not.toBe(field);
    field.focus();
    expect(document.activeElement).not.toBe(field);
    const closing = accordionAnimation(content, "accordion-up");
    const closingHeights = sampleHeights(content, closing);
    expect(closingHeights.start).toBeGreaterThan(1);
    expect(closingHeights.mid).toBeGreaterThan(1);
    expect(closingHeights.mid).toBeLessThan(closingHeights.start - 1);
    expect(closingHeights.end).toBeLessThan(1);
    await finishClosing(content, closing);
    expect(screen.queryByLabelText("Find in session")).toBeNull();
    expect(container.firstElementChild!.getBoundingClientRect().height).toBe(0);
  });

  it("does not animate a find bar that is already open on mount", () => {
    useFind.setState({ open: true });
    render(<FindBar />);
    const field = screen.getByLabelText("Find in session");
    const content = field.closest<HTMLElement>('[data-slot="collapsible-content"]')!;
    expect(content.getAnimations()).toHaveLength(0);
    expect(content.getBoundingClientRect().height).toBeGreaterThan(10);
  });
});

const subagentParentEntries: Entry[] = [
  { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null } },
  {
    Tool: {
      id: "sp1",
      title: "m4code_spawn_subagent",
      kind: "other",
      status: "Done",
      content: [],
      locations: [],
      subagent: null,
      details: {
        request: '{"harness":"opencode"}',
        response: "Started subagent sub-1 on OpenCode. Its report arrives automatically when its turn ends.",
      },
    } as unknown as ToolCall,
  },
  {
    Tool: {
      id: "sp2",
      title: "m4code_spawn_subagent",
      kind: "other",
      status: "Done",
      content: [],
      locations: [],
      subagent: null,
      details: {
        request: '{"harness":"opencode"}',
        response: "Started subagent sub-2 on OpenCode. Its report arrives automatically when its turn ends.",
      },
    } as unknown as ToolCall,
  },
  { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null } },
];

function mkSubagentThread(overrides: Partial<ThreadSummary> & { id: string; title: string }): ThreadSummary {
  return {
    projectId: null,
    cwd: "/repo",
    harness: "opencode",
    model: "deepseek-free",
    effort: null,
    permission: null,
    status: "working",
    statusReason: null,
    createdAt: 10_000,
    lastActivity: 11_000,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    closedAt: null,
    parentId: "parent",
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    position: null,
    native: false,
    ...overrides,
  };
}

function seedSubagents() {
  useAppStore.setState({
    threads: {
      parent: mkSubagentThread({ id: "parent", title: "Parent", parentId: null, harness: "claude", status: "idle" }),
      "sub-1": mkSubagentThread({ id: "sub-1", title: "DeepSeek auth audit", currentStep: "Reading auth.rs" }),
      "sub-2": mkSubagentThread({ id: "sub-2", title: "DeepSeek CSS check", currentStep: "Reading theme.css" }),
    },
    details: {
      parent: { entries: subagentParentEntries, entryTimestamps: [10_000, 10_000, 10_500, 10_500], entryOrigins: [], state: null },
    },
  });
}

const subagentGroup = {
  notices: [
    { kind: "notice" as const, key: "notice-0", index: 0, text: "Spawned subagent New session (OpenCode).", error: false, event: null, timestamp: 10_000 },
    { kind: "notice" as const, key: "notice-3", index: 3, text: "Spawned subagent New session (OpenCode).", error: false, event: null, timestamp: 10_500 },
  ],
};

describe("subagent notice group", () => {
  it("animates its list open and closed, and force-open shows it at full height", async () => {
    seedSubagents();
    const { rerender } = render(<SubagentNoticeGroup threadId="parent" group={subagentGroup} />);
    const group = () => document.querySelector<HTMLElement>('[data-subagent-notice="group"]')!;
    const content = () => group().querySelector<HTMLElement>('[data-slot="collapsible-content"]')!;
    expect(content().dataset.state).toBe("open");
    expect(content().getAnimations()).toHaveLength(0);
    expect(content().getBoundingClientRect().height).toBeGreaterThan(10);
    await nextFrame();

    fireEvent.click(screen.getByRole("button", { expanded: true }));
    expect(content().dataset.state).toBe("closed");
    const closing = accordionAnimation(content(), "accordion-up");
    const closingHeights = sampleHeights(content(), closing);
    expect(closingHeights.start).toBeGreaterThan(1);
    expect(closingHeights.mid).toBeGreaterThan(1);
    expect(closingHeights.mid).toBeLessThan(closingHeights.start - 1);
    expect(closingHeights.end).toBeLessThan(1);
    await finishClosing(content(), closing);

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(content().dataset.state).toBe("open");
    const opening = accordionAnimation(content(), "accordion-down");
    const openingHeights = sampleHeights(content(), opening);
    expect(openingHeights.start).toBeLessThan(1);
    expect(openingHeights.mid).toBeGreaterThan(1);
    expect(openingHeights.mid).toBeLessThan(openingHeights.end - 1);
    opening.finish();

    // Collapse again, then find in session forces the list open without waiting for an animation.
    fireEvent.click(screen.getByRole("button", { expanded: true }));
    await finishClosing(content(), accordionAnimation(content(), "accordion-up"));
    rerender(<SubagentNoticeGroup threadId="parent" group={subagentGroup} forceOpen />);
    expect(screen.getByRole("button", { expanded: true })).toBeTruthy();
    expect(content().hidden).toBe(false);
    expect(content().getBoundingClientRect().height).toBeGreaterThan(10);
    expect(content().getAnimations()).toHaveLength(0);
    expect(screen.getByText("DeepSeek auth audit")).toBeTruthy();
  });
});
