import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { usePendingSends } from "@/runtime/pendingSends";
import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { ChatView } from "./ChatView";
import "@/ui/theme.css";

let unmount = () => {};
afterEach(() => {
  unmount();
  vi.restoreAllMocks();
  usePendingSends.setState({ byThread: {} });
  useAppStore.setState({ details: {} });
});

const send = (text: string) => usePendingSends.getState().add({ threadId: "t", text, after: 0 });

/** Mounts the view and returns as soon as React has committed what it does at once: nothing deferred has had its turn. */
function open(): HTMLElement {
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "height:600px;display:flex;flex-direction:column";
  const root = createRoot(host);
  unmount = () => {
    root.unmount();
    host.remove();
  };
  flushSync(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <ChatView threadId="t" />
        </TooltipProvider>
      </QueryClientProvider>,
    ));
  return host;
}

const bubble = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll('[data-slot="message-content"]')].find((el) => el.textContent?.includes(text));

function opacity(element: Element): number {
  let shown = 1;
  for (let el: Element | null = element; el !== null; el = el.parentElement) shown *= Number(getComputedStyle(el).opacity);
  return shown;
}

it("draws a new session's first message in the session's first frame, fully opaque", () => {
  send("Fix the parser");
  const host = open();

  expect(bubble(host, "Fix the parser")).toBeDefined();
  expect(opacity(bubble(host, "Fix the parser")!)).toBe(1);
});

it("shows a conversation it holds from the first frame on a computer", () => {
  useAppStore.setState({ details: { t: { entries: [{ User: "An old message" }], state: null } } });

  expect(bubble(open(), "An old message")).toBeDefined();
});

it("still opens a conversation it holds before building its messages on a phone", () => {
  const real = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => real(query.includes("pointer: coarse") ? "all" : query));
  useAppStore.setState({ details: { t: { entries: [{ User: "An old message" }], state: null } } });
  send("And another");

  expect(bubble(open(), "An old message")).toBeUndefined();
});

it("still fades in a message sent while the conversation is open", async () => {
  send("Fix the parser");
  const host = open();

  send("Then the lexer");
  await expect.poll(() => bubble(host, "Then the lexer")).toBeDefined();

  expect(opacity(bubble(host, "Then the lexer")!)).toBeLessThan(1);
});
