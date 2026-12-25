import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "@testing-library/react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import { ChatView } from "@/chat/ChatView";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { usePendingSends } from "@/runtime/pendingSends";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { Home } from "./Home";
import "@/ui/theme.css";

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

let unmount = () => {};
afterEach(async () => {
  unmount();
  usePendingSends.setState({ byThread: {}, starting: null });
  useSelection.setState({ threadId: null });
  useAppStore.setState({ details: {}, threads: {}, environments: {}, threadHosts: {}, primaryHostId: null });
  localStorage.clear();
  vi.unstubAllGlobals();
});

function summary(id: string): ThreadSummary {
  return {
    id,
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
  };
}

function seed(): void {
  useAppStore.setState({
    projects: [{ id: "p1", name: "One", path: "/work/one", branch: null, remote: null, trusted: true, addedAt: 1 }],
    harnesses: [
      {
        harness: "claude",
        name: "Claude Code",
        enabled: true,
        problem: null,
        models: [{ id: "opus", name: "Opus", efforts: [] }],
        efforts: [],
        permissions: ["auto"],
        capabilities: [],
        steering: "active",
        steeringInterruptsTools: false,
        steeringAcceptsAttachments: true,
        commands: [],
      },
    ],
  });
}

function View() {
  const threadId = useSelection((state) => state.threadId);
  return threadId ? <ChatView key={threadId} threadId={threadId} /> : <Home />;
}

function mount(style: string): HTMLElement {
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = style;
  const root = createRoot(host);
  unmount = () => {
    root.unmount();
    host.remove();
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <View />
        </TooltipProvider>
      </QueryClientProvider>,
    ));
  return host;
}

const bubbles = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll('[data-slot="message-content"]')].filter((el) => el.textContent?.includes(text));

function opacity(element: Element): number {
  let shown = 1;
  for (let el: Element | null = element; el !== null; el = el.parentElement) shown *= Number(getComputedStyle(el).opacity);
  return shown;
}

it("draws a new session's first message while starting, then hands it to the real session in place", () => {
  seed();
  const key = usePendingSends.getState().begin({ text: "Build the parser", after: 0, harness: "claude", name: "Claude Code" });
  const host = mount("width:1000px;height:700px;display:flex;flex-direction:column");

  const before = bubbles(host, "Build the parser")[0];
  expect(before).toBeDefined();
  expect(bubbles(host, "Build the parser")).toHaveLength(1);
  expect(opacity(before!)).toBe(1);
  const from = before!.getBoundingClientRect();

  // The host answers with the thread it made: the pending message moves to its id and the real session opens.
  useAppStore.setState({ threads: { t2: summary("t2") } });
  act(() => {
    usePendingSends.getState().land(key, "t2");
    useSelection.getState().select("t2");
  });

  const after = bubbles(host, "Build the parser")[0];
  expect(after).toBeDefined();
  expect(bubbles(host, "Build the parser")).toHaveLength(1);
  expect(opacity(after!)).toBe(1);
  const to = after!.getBoundingClientRect();
  expect(Math.abs(to.top - from.top)).toBeLessThanOrEqual(1);
  expect(Math.abs(to.left - from.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(to.width - from.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(to.height - from.height)).toBeLessThanOrEqual(1);
});

it("fits a starting session on a phone above the composer", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(max-width: 767px)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  seed();
  usePendingSends.getState().begin({ text: "Fix the parser on a phone", after: 0, harness: "claude", name: "Claude Code" });
  const host = mount("width:390px;height:844px;position:fixed;left:0;top:0;display:flex;flex-direction:column");

  const bubble = bubbles(host, "Fix the parser on a phone")[0];
  expect(bubble).toBeDefined();
  expect(opacity(bubble!)).toBe(1);
  expect(bubbles(host, "Fix the parser on a phone")).toHaveLength(1);
  const rect = bubble!.getBoundingClientRect();
  const composer = host.querySelector('[aria-label="First message"]')!.getBoundingClientRect();
  expect(rect.left).toBeGreaterThanOrEqual(0);
  expect(rect.right).toBeLessThanOrEqual(390);
  expect(rect.top).toBeGreaterThanOrEqual(0);
  expect(composer.top).toBeGreaterThan(rect.bottom);
  expect(composer.bottom).toBeLessThanOrEqual(844);
  expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth + 1);
});
