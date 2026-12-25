import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import { useAppStore, type ThreadDetails } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { ChatTimeline } from "./ChatTimeline";
import "@/ui/theme.css";

let unmount = () => {};
afterEach(() => {
  unmount();
  useAppStore.setState({ details: {} });
});

const paragraphs = (name: string, count: number) =>
  Array.from({ length: count }, (_, at) => `${name} ${at + 1}. The loop reads until the closing quote and, finding the end of the input instead, leaves the way a finished string does, so the caller takes a partial token for a whole one.`).join("\n\n");

const tool = (id: string): Entry => ({
  Tool: { id, title: `Run ${id}`, kind: "execute", status: "Done", content: [], locations: [], subagent: null },
});

/** What the host would hold: `running` leaves the run open, otherwise it ended after three seconds. */
function hold(entries: Entry[], running: boolean) {
  const state = {
    plan: [], commands: [], config: [], modes: [], mode: null, pending: [], queued: [], checkpoints: [],
    turnStartedAt: running ? 1_000 : null,
    turns: [{ entryIndex: 0, startedAt: 1_000, endedAt: running ? null : 4_000 }],
    configErrors: [], attachedGithub: [], linkedSessions: [],
  } as unknown as ThreadDetails["state"];
  flushSync(() => useAppStore.setState({ details: { t: { entries, state } } }));
}

function open(width: number) {
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = `position:fixed;top:0;left:0;width:${width}px;height:600px;display:flex;flex-direction:column`;
  const root = createRoot(host);
  unmount = () => {
    root.unmount();
    host.remove();
  };
  flushSync(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <ChatTimeline threadId="t" />
        </TooltipProvider>
      </QueryClientProvider>,
    ));
  const scroller = host.querySelector<HTMLElement>('[aria-label="Conversation"]')!;
  const fromEnd = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  /** Whether any of an element can be seen in the conversation's pane. */
  const seen = (element: Element | null) => {
    if (element === null) return false;
    const box = element.getBoundingClientRect();
    const pane = scroller.parentElement!.getBoundingClientRect();
    return box.top >= pane.top - 1 && box.bottom <= pane.bottom + 1 && box.height > 0;
  };
  const header = () => host.querySelector('[data-turn="working"] [data-slot="trace-line"], [data-turn="working"] button');
  const pinned = () => host.querySelector('[data-turn="pinned"]');
  const line = (start: string) => [...host.querySelectorAll("p")].find((p) => p.textContent?.startsWith(start));
  const scrollTo = async (element: Element, offset: number) => {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
    await frames();
  };
  const thumbColor = () => getComputedStyle(scroller, "::-webkit-scrollbar-thumb").backgroundColor;
  return { host, scroller, fromEnd, seen, header, pinned, line, scrollTo, thumbColor };
}

/** Long enough for the virtualizer to measure and the observers to say what they saw. */
async function frames(count = 6) {
  for (let at = 0; at < count; at += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
}

for (const [name, width] of [["desktop", 900], ["phone", 390]] as const) {
  describe(`the timeline at ${name} width`, () => {
    const start: Entry[] = [
      { User: "Fix the parser" },
      { Agent: "Let me look." },
      tool("one"),
      { Agent: "Now the other side." },
      tool("two"),
    ];

    it("keeps the status in view: under a message three screens long, and as one line when scrolled up", async () => {
      hold(start, true);
      const view = open(width);
      hold([...start, { Agent: paragraphs("Case", 24) }, tool("three")], true);
      await frames();
      expect(view.scroller.scrollHeight).toBeGreaterThan(view.scroller.clientHeight * 3);
      await expect.poll(() => view.seen(view.header())).toBe(true);
      expect(view.pinned()).toBeNull();

      view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      view.scroller.scrollTop = 100;
      await expect.poll(() => view.seen(view.pinned())).toBe(true);
      expect(view.pinned()!.textContent).toContain("Working");
      expect(view.pinned()!.textContent).toContain("Run three");
      expect(view.pinned()!.getBoundingClientRect().height).toBeLessThan(48);
      expect(view.seen(view.header())).toBe(false);
      expect(view.scroller.scrollWidth).toBeLessThanOrEqual(view.scroller.clientWidth);
    });

    it("shows the chat scrollbar only while scrolling, keeping the gutter reserved", async () => {
      hold([...start, { Agent: paragraphs("Case", 24) }], false);
      const view = open(width);
      await frames();
      expect(view.scroller.scrollHeight).toBeGreaterThan(view.scroller.clientHeight * 2);
      const isHidden = (color: string) => color === "rgba(0, 0, 0, 0)" || color === "transparent";
      await expect.poll(() => isHidden(view.thumbColor()), { timeout: 2500 }).toBe(true);
      const gutter = view.scroller.offsetWidth - view.scroller.clientWidth;

      view.scroller.scrollTop = 100;
      await expect.poll(() => !isHidden(view.thumbColor())).toBe(true);
      expect(view.scroller.offsetWidth - view.scroller.clientWidth).toBe(gutter);

      // The scrollbar hides itself again once scrolling stops.
      await expect.poll(() => isHidden(view.thumbColor()), { timeout: 2500 }).toBe(true);
      expect(view.scroller.offsetWidth - view.scroller.clientWidth).toBe(gutter);
    });

    it("follows the end while the reply streams", async () => {
      hold(start, true);
      const view = open(width);
      for (let count = 1; count <= 8; count += 1) {
        hold([...start, { Agent: paragraphs("Case", count) }], true);
        await frames(3);
        expect(view.fromEnd()).toBeLessThanOrEqual(1);
      }
    });

    it("keeps the line being read where it is through streaming and through the fold", async () => {
      const long: Entry = { Agent: paragraphs("Case", 6) };
      hold([...start, long, tool("three")], true);
      const view = open(width);
      await frames();
      await view.scrollTo(view.line("Case 3.")!, 40);
      const top = () => view.line("Case 3.")!.getBoundingClientRect().top;
      const before = top();
      for (let count = 1; count <= 6; count += 1) {
        hold([...start, long, tool("three"), { Agent: paragraphs("More", count) }], true);
        await frames(3);
        expect(Math.abs(top() - before)).toBeLessThanOrEqual(1);
      }
      // The run ends: the notes above join the work beside them, and rows above the reader go.
      hold([...start, long, tool("three"), { Agent: paragraphs("More", 6) }], false);
      await frames();
      expect(view.line("Let me look.")).toBeUndefined();
      expect(Math.abs(top() - before)).toBeLessThanOrEqual(1);
    });
  });
}
