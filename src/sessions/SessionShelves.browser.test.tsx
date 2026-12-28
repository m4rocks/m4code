import "@/ui/theme.css";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { SessionList } from "./SessionList";
import { UsageFooter } from "./UsageFooter";

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;

function thread(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    projectId: null,
    cwd: "/work/app",
    title: `Session ${id}`,
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: NOW,
    lastActivity: NOW - 60_000,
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

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  useSelection.setState({ threadId: null });
  useAppStore.setState({ projects: [], threads: {}, environments: {}, threadHosts: {}, harnesses: [] });
});

it("fades the rows that scroll under the usage limits, with no shelf between them and under an open one", async () => {
  const frame = document.createElement("div");
  frame.style.cssText = "position:fixed;left:0;top:0;display:flex;flex-direction:column;width:280px;height:600px";
  document.body.replaceChildren(frame);
  const seed = (threads: ThreadSummary[]) => useAppStore.setState({
    threads: Object.fromEntries(threads.map((entry) => [entry.id, entry])),
    harnesses: ["claude", "codex"].map((harness) => ({ harness, name: harness, enabled: true, capabilities: ["usage"], models: [] })) as unknown as HarnessInfo[],
  });
  /** How far the lowest fade is from the usage lines it stands over. */
  const gap = () => {
    const fades = [...document.querySelectorAll("[data-list-fade]")].map((fade) => fade.getBoundingClientRect().bottom);
    return screen.getByLabelText("Usage").getBoundingClientRect().top - Math.max(...fades);
  };
  seed(Array.from({ length: 20 }, (_, at) => thread(`live${at}`)));
  render(<><SessionList /><UsageFooter /></>, { container: frame });
  expect(Math.abs(gap())).toBeLessThanOrEqual(1);

  act(() => seed([thread("live"), ...Array.from({ length: 20 }, (_, at) => thread(`gone${at}`, { closedAt: NOW - HOUR }))]));
  fireEvent.click(screen.getByRole("button", { name: /Closed/ }));
  await waitFor(() => expect(gap()).toBeLessThanOrEqual(5));
  // The end of the shelf can still be read: its last row scrolls clear of the fade.
  const content = document.querySelector<HTMLElement>('[data-slot="collapsible-content"][data-state="open"]')!;
  const viewport = content.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  const last = () => Math.max(...[...content.querySelectorAll("[data-session-id] > div:nth-child(2)")].map((line) => line.getBoundingClientRect().bottom));
  await waitFor(() => {
    viewport.scrollTop = viewport.scrollHeight;
    expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThanOrEqual(1);
    expect(last()).toBeLessThanOrEqual(content.querySelector("[data-list-fade]")!.getBoundingClientRect().top + 1);
  });
});

describe("session shelves", () => {
  function animationFor(element: HTMLElement, name: string): CSSAnimation {
    const animation = element.getAnimations().find((candidate) => (candidate as CSSAnimation).animationName === name) as
      | CSSAnimation
      | undefined;
    expect(animation).toBeDefined();
    return animation!;
  }

  function heightsAt(element: HTMLElement, animation: CSSAnimation, times: number[]): number[] {
    animation.pause();
    return times.map((time) => {
      animation.currentTime = time;
      return element.getBoundingClientRect().height;
    });
  }

  it("fades the foot of the list and animates an open shelf's height", async () => {
    const frame = document.createElement("div");
    Object.assign(frame.style, {
      position: "fixed",
      left: "0",
      top: "0",
      display: "flex",
      flexDirection: "column",
      width: "280px",
      height: "600px",
    });
    document.body.replaceChildren(frame);
    useAppStore.setState({
      projects: [],
      threads: Object.fromEntries(
        [
          thread("live"),
          thread("later", { snoozedUntil: NOW + HOUR }),
          thread("gone", { closedAt: NOW - HOUR }),
        ].map((entry) => [entry.id, entry]),
      ),
    });
    render(<SessionList />, { container: frame });

    const fade = document.querySelector<HTMLElement>("[data-list-fade]")!;
    const shelves = document.querySelector<HTMLElement>('[aria-label="Shelves"]')!;
    expect(getComputedStyle(fade).backgroundImage).toContain("linear-gradient");
    expect(getComputedStyle(fade).pointerEvents).toBe("none");
    expect(Math.abs(fade.getBoundingClientRect().bottom - shelves.getBoundingClientRect().top)).toBeLessThanOrEqual(1);
    expect(document.querySelector<HTMLElement>('[data-slot="collapsible-content"]')!.hidden).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Snoozed/ }));
    const content = [...document.querySelectorAll<HTMLElement>('[data-slot="collapsible-content"]')].find(
      (element) => element.dataset.state === "open",
    )!;
    expect(content.hidden).toBe(false);
    const openingAnimation = animationFor(content, "shelf-open");
    const opening = (openingAnimation.effect as KeyframeEffect).getKeyframes();
    expect(opening.length).toBeGreaterThanOrEqual(2);
    expect(opening.some((keyframe) => "gridTemplateRows" in keyframe)).toBe(true);
    // The virtualized rows settle after mounting; the height must approach its final value without overshooting and
    // snapping back at the end.
    const openingHeights = heightsAt(content, openingAnimation, [0, 40, 80, 120, 160]);
    openingAnimation.finish();
    const finalHeight = content.getBoundingClientRect().height;
    expect(finalHeight).toBeGreaterThan(0);
    expect(openingHeights[0]).toBeLessThan(1);
    for (let index = 1; index < openingHeights.length; index++) {
      expect(openingHeights[index]!).toBeGreaterThanOrEqual(openingHeights[index - 1]! - 0.5);
    }
    for (const height of openingHeights) expect(height).toBeLessThanOrEqual(finalHeight + 0.5);

    // Closing runs the reverse height animation before the rows leave the DOM.
    fireEvent.click(screen.getByRole("button", { name: /Snoozed/ }));
    expect(content.dataset.state).toBe("closed");
    const closingAnimation = animationFor(content, "shelf-close");
    const closing = (closingAnimation.effect as KeyframeEffect).getKeyframes();
    expect(closing.length).toBeGreaterThanOrEqual(2);
    expect(closing.some((keyframe) => "gridTemplateRows" in keyframe)).toBe(true);
    const closingHeights = heightsAt(content, closingAnimation, [0, 40, 80, 120, 160]);
    for (let index = 1; index < closingHeights.length; index++) {
      expect(closingHeights[index]!).toBeLessThanOrEqual(closingHeights[index - 1]! + 0.5);
    }
    closingAnimation.currentTime = 160;
    closingAnimation.play();
    await waitFor(() => expect(content.hidden || !content.isConnected).toBe(true));
  });
});
