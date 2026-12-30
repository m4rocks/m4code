import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { ThreadState } from "@/protocol/ThreadState";
import { usePendingSends } from "@/runtime/pendingSends";
import { useSelection } from "@/runtime/selection";
import { useAppStore, type ThreadDetails } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { scrollTimelineToEnd } from "../actions";
import { useResolvedRequests } from "../dock/resolvedRequests";
import { ChatTimeline } from "./ChatTimeline";
import "@/ui/theme.css";

let unmount = () => {};
afterEach(() => {
  unmount();
  useAppStore.setState({ details: {} });
  useSelection.setState({ threadId: null, unreadReply: null });
  usePendingSends.setState({ byThread: {} });
  useResolvedRequests.setState({ byThread: {} });
});

const paragraphs = (name: string, count: number) =>
  Array.from({ length: count }, (_, at) => `${name} ${at + 1}. The loop reads until the closing quote and, finding the end of the input instead, leaves the way a finished string does, so the caller takes a partial token for a whole one.`).join("\n\n");

const tool = (id: string): Entry => ({
  Tool: { id, title: `Run ${id}`, kind: "execute", status: "Done", content: [], locations: [], subagent: null },
});

/**
 * What the host would hold: `running` leaves the run open, otherwise it ended after three seconds. `seeded` is a copy
 * kept from the last visit, shown until the host answers.
 */
function hold(entries: Entry[], running: boolean, seeded = false, pending: ThreadState["pending"] = []) {
  const state = {
    plan: [], commands: [], config: [], modes: [], mode: null, pending, queued: [], checkpoints: [],
    turnStartedAt: running ? 1_000 : null,
    turns: [{ entryIndex: 0, startedAt: 1_000, endedAt: running ? null : 4_000 }],
    configErrors: [], attachedGithub: [], linkedSessions: [],
  } as unknown as ThreadDetails["state"];
  flushSync(() => useAppStore.setState({ details: { t: { entries, state, ...(seeded && { seeded }) } } }));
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
  /** Whether all of an element can be seen in the conversation's pane. */
  const seen = (element: Element | null) => {
    if (element === null) return false;
    const box = element.getBoundingClientRect();
    const pane = scroller.parentElement!.getBoundingClientRect();
    return box.top >= pane.top - 1 && box.bottom <= pane.bottom + 1 && box.height > 0;
  };
  /** Whether any part of an element intersects the conversation's pane. */
  const anySeen = (element: Element | null) => {
    if (element === null) return false;
    const box = element.getBoundingClientRect();
    const pane = scroller.parentElement!.getBoundingClientRect();
    return box.bottom > pane.top + 1 && box.top < pane.bottom - 1 && box.height > 0;
  };
  const header = () => host.querySelector('[data-turn="working"] [data-slot="trace-line"], [data-turn="working"] button');
  const statusBlock = () => host.querySelector('[data-turn="working"], [data-turn="subagents"], [data-turn="starting"]');
  const pinned = () => host.querySelector('[data-turn="pinned"]');
  const line = (start: string) => [...host.querySelectorAll("p")].find((p) => p.textContent?.startsWith(start));
  const scrollTo = async (element: Element, offset: number) => {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
    await frames();
  };
  const thumbColor = () => getComputedStyle(scroller, "::-webkit-scrollbar-thumb").backgroundColor;
  return { host, scroller, fromEnd, seen, anySeen, header, statusBlock, pinned, line, scrollTo, thumbColor };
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
      hold([...start, { Agent: paragraphs("Case", 26) }, tool("three")], true);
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

    const top = (view: ReturnType<typeof open>, element: Element | null) =>
      element!.getBoundingClientRect().top - view.scroller.getBoundingClientRect().top;
    const earlier: Entry[] = [{ User: "Before" }, { Agent: paragraphs("Old", 30) }];
    const reply = (view: ReturnType<typeof open>) => view.line("Case 1.") ?? null;
    const unread = () => flushSync(() => useSelection.setState({ threadId: "t", unreadReply: {} }));

    it("opens an unread long reply at its start, under its question, and one already read at the end", async () => {
      const long: Entry[] = [...earlier, { User: "Explain it" }, { Agent: paragraphs("Case", 30) }];
      hold(long, false);
      const read = open(width);
      await frames();
      expect(read.fromEnd()).toBeLessThanOrEqual(1);
      unmount();

      unread();
      const view = open(width);
      await frames();
      expect(view.seen(reply(view))).toBe(true);
      expect(top(view, reply(view))).toBeLessThan(240);
      expect(view.host.textContent).toContain("Explain it");
      expect(view.host.textContent).toContain("Jump to latest");
      const at = view.scroller.scrollTop;
      await frames(20);
      expect(Math.abs(view.scroller.scrollTop - at)).toBeLessThanOrEqual(1);
    });

    it("opens an unread reply to a very long message at the reply", async () => {
      hold([...earlier, { User: paragraphs("Ask", 12) }, { Agent: paragraphs("Case", 30) }], false);
      unread();
      const view = open(width);
      await expect.poll(() => view.seen(reply(view))).toBe(true);
      expect(top(view, reply(view))).toBeLessThan(60);
    });

    it("opens an unread short reply where it always did", async () => {
      hold([...earlier, { User: "Explain it" }, { Agent: "Done." }], false);
      const read = open(width);
      await frames();
      const at = read.scroller.scrollTop;
      unmount();
      unread();
      const view = open(width);
      await frames();
      expect(Math.abs(view.scroller.scrollTop - at)).toBeLessThanOrEqual(1);
      expect(view.seen(view.line("Done.") ?? null)).toBe(true);
    });

    it("finds an unread reply the kept copy did not have yet, and lets go once the reader scrolls", async () => {
      hold(earlier, false, true);
      unread();
      const view = open(width);
      await frames();
      const whole: Entry[] = [...earlier, { User: "Explain it" }, { Agent: paragraphs("Case", 30) }];
      hold(whole, false);
      await frames(40);
      expect(view.seen(reply(view))).toBe(true);

      view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
      view.scroller.scrollTop += 700;
      await frames();
      const at = view.scroller.scrollTop;
      hold([...whole, tool("one"), { Agent: paragraphs("Next", 8) }], false);
      await frames();
      expect(Math.abs(view.scroller.scrollTop - at)).toBeLessThanOrEqual(1);
    });

    it("keeps the reader at the reply when another turn starts, and goes back to it from a notice", async () => {
      const whole: Entry[] = [...earlier, { User: "Explain it" }, { Agent: paragraphs("Case", 30) }];
      hold(whole, false);
      const view = open(width);
      await frames();
      expect(view.fromEnd()).toBeLessThanOrEqual(1);
      unread();
      await expect.poll(() => view.seen(reply(view))).toBe(true);
      const at = view.scroller.scrollTop;
      hold(whole, true);
      await frames();
      hold([...whole, tool("one"), { Agent: paragraphs("Next", 8) }], true);
      await frames();
      expect(Math.abs(view.scroller.scrollTop - at)).toBeLessThanOrEqual(1);
    });

    // Rows of many kinds and sizes, so what a row is guessed to be tall and what it is differ both ways.
    const varied = (count: number): Entry[] => Array.from({ length: count }, (_, at): Entry[] => [
      { User: `Ask ${at}` },
      tool(`t${at}`),
      { Agent: at % 2 === 0 ? `Short ${at}\n\n${Array.from({ length: 30 }, () => "- a").join("\n")}` : `| a | b |\n|---|---|\n${Array.from({ length: 12 }, (_, row) => `| ${row} | ${"word ".repeat(30)} |`).join("\n")}` },
    ]).flat();
    const sentAt = (view: ReturnType<typeof open>) => top(view, view.line("Newest") ?? null);
    const send = (after: number) => flushSync(() => void usePendingSends.getState().add({ threadId: "t", text: "Newest", after }));

    it("puts a sent message at the top while a fling from before the send is still running out", async () => {
      const long = varied(30);
      hold(long, false);
      const view = open(width);
      await frames(20);
      view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      view.scroller.scrollTop *= 0.5;
      await frames(20);
      send(long.length);
      // Momentum moves the view with no touch or wheel event of its own.
      for (let step = 0; step < 40; step += 1) {
        await frames(1);
        view.scroller.scrollTop -= 60;
      }
      await expect.poll(() => sentAt(view)).toBeLessThan(80);
      hold([...long, { User: "Newest" }, { Agent: "On it." }], true);
      await frames(20);
      expect(sentAt(view)).toBeGreaterThanOrEqual(0);
      expect(sentAt(view)).toBeLessThan(80);
    });

    it("lets a new wheel turn stop the slide to a sent message, but not the tail of an older one or a sideways one", async () => {
      const long = varied(30);
      hold(long, false);
      const view = open(width);
      await frames(20);
      const wheel = (deltaY: number, at = performance.now()) => {
        const event = new WheelEvent("wheel", { deltaY, deltaX: 5, bubbles: true });
        Object.defineProperty(event, "timeStamp", { value: at });
        view.scroller.dispatchEvent(event);
      };
      wheel(-100);
      view.scroller.scrollTop *= 0.5;
      await frames(20);
      const turned = performance.now();
      wheel(-20, turned);
      send(long.length);
      for (let step = 0; step < 10; step += 1) {
        // Drawing the message can hold the page still for longer than the tail pauses.
        wheel(-10, turned + 16 * (step + 1));
        view.scroller.scrollTop -= 10;
        await frames(1);
      }
      await expect.poll(() => sentAt(view)).toBeLessThan(80);
      await new Promise((resolve) => setTimeout(resolve, 400));

      flushSync(() => void usePendingSends.getState().add({ threadId: "t", text: "Second", after: long.length }));
      wheel(0);
      await expect.poll(() => top(view, view.line("Second") ?? null)).toBeLessThan(80);
      await new Promise((resolve) => setTimeout(resolve, 400));

      wheel(-100);
      view.scroller.scrollTop *= 0.5;
      await new Promise((resolve) => setTimeout(resolve, 400));
      flushSync(() => void usePendingSends.getState().add({ threadId: "t", text: "Third", after: long.length }));
      wheel(-100);
      const at = view.scroller.scrollTop;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(Math.abs(view.scroller.scrollTop - at)).toBeLessThanOrEqual(2);
      expect(view.fromEnd()).toBeGreaterThan(600);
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

    it("keeps the view where it is as notes fold while the turn runs, and follows the end when it is there", async () => {
      const long: Entry = { Agent: paragraphs("Case", 6) };
      const live: Entry[] = [...start, long, tool("three")];
      hold(live, true);
      const view = open(width);
      const talk = async (from: number, check: () => void) => {
        for (let at = from; at < from + 5; at += 1) {
          live.push({ Agent: `Checking part ${at}.` });
          hold([...live], true);
          await frames(3);
          expect(view.line(`Checking part ${at}.`)).toBeDefined();
          expect(view.line(`Checking part ${at - 1}.`)).toBeUndefined();
          check();
          live.push(tool(`part-${at}`));
          hold([...live], true);
          await frames(3);
          check();
        }
      };
      await talk(1, () => expect(view.fromEnd()).toBeLessThanOrEqual(1));
      await view.scrollTo(view.line("Case 3.")!, 40);
      const before = view.line("Case 3.")!.getBoundingClientRect().top;
      await talk(6, () => expect(Math.abs(view.line("Case 3.")!.getBoundingClientRect().top - before)).toBeLessThanOrEqual(1));
    });

    it("keeps the step being read in an opened line where it is as messages come and the run ends", async () => {
      const long: Entry = { Agent: paragraphs("Case", 6) };
      const steps = (name: string) => Array.from({ length: 40 }, (_, at) => tool(`${name}-${at}`));
      const live: Entry[] = [{ User: "Go" }, long, ...steps("early"), { Agent: "Looking." }, ...steps("late")];
      hold(live, true);
      const view = open(width);
      await frames();
      flushSync(() => view.host.querySelector<HTMLElement>('[data-turn="working"] button')!.click());
      await frames(20);
      live.push({ Agent: "Found it." });
      hold([...live], true);
      await frames(20);
      const step = () => [...view.host.querySelectorAll<HTMLElement>("span")].find((span) => span.textContent === "Run late-20")!;
      await view.scrollTo(step(), 200);
      await frames(20);
      const before = step().getBoundingClientRect().top;
      live.push(tool("next"), { Agent: "Fixed it." });
      hold([...live], true);
      await frames(20);
      expect(Math.abs(step().getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
      hold([...live], false);
      await frames(20);
      expect(Math.abs(step().getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
    });

    it("keeps the header of an expanded work line at the top, while it works and after it settles", async () => {
      const steps = Array.from({ length: 40 }, (_, at) => tool(`step-${at}`));
      hold([{ User: "Go" }, ...steps], true);
      const view = open(width);
      await frames();
      flushSync(() => view.host.querySelector<HTMLElement>('[data-turn="working"] button')!.click());
      await frames(20);
      const live = view.host.querySelector<HTMLElement>('[data-turn="working"] [data-slot="trace-collapsible-trigger"]')!.parentElement!;
      await view.scrollTo(live, -100);
      expect(Math.abs(top(view, live))).toBeLessThanOrEqual(1);
      expect(view.pinned()).toBeNull();

      hold([{ User: "Go" }, ...steps, { Agent: "Done." }], false);
      await frames(20);
      const settled = view.host.querySelector<HTMLElement>('[data-turn="done"] [data-slot="trace-collapsible-trigger"]')!.parentElement!;
      await view.scrollTo(settled, -100);
      expect(Math.abs(top(view, settled))).toBeLessThanOrEqual(1);
    });

    it("shows the line that took in a tall message the reader was in the middle of", async () => {
      const tall: Entry = { Agent: "a\n\n".repeat(60).trim() };
      const live: Entry[] = [{ User: "Go" }, tool("one"), tall, tool("two"), { Agent: paragraphs("End", 12) }];
      hold(live.slice(0, 4), true);
      const view = open(width);
      await frames();
      const row = () => [...view.host.querySelectorAll<HTMLElement>("[data-index]")].find((one) => one.textContent?.startsWith("aaaa"));
      while (row() === undefined) await view.scrollTo(view.scroller.querySelector("[data-index]")!, 0);
      await view.scrollTo(row()!, -900);
      hold(live, false);
      await frames();
      expect(row()).toBeUndefined();
      expect(view.seen(view.host.querySelector('[data-turn="done"]'))).toBe(true);
    });

    it("never shows the pinned line while any part of the in-timeline status is still visible", async () => {
      hold(start, true);
      const view = open(width);
      hold([...start, { Agent: paragraphs("Case", 26) }, tool("three")], true);
      await frames();
      expect(view.scroller.scrollHeight).toBeGreaterThan(view.scroller.clientHeight * 3);

      // Scroll from the bottom to the top in small steps. At every position, the pinned line and the
      // in-timeline status must never both have any part visible at the same time.
      const max = view.scroller.scrollHeight - view.scroller.clientHeight;
      for (let top = max; top >= 0; top -= 16) {
        view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        view.scroller.scrollTop = top;
        await frames(2);
        const statusVisible = view.anySeen(view.statusBlock());
        const pinnedVisible = view.anySeen(view.pinned());
        expect(statusVisible && pinnedVisible).toBe(false);
      }
    });

    it("drops the pinned line when a busy page hears in one call that the status left and came back", async () => {
      const Native = window.IntersectionObserver;
      let release = () => {};
      // The browser's own observations, handed over together as they are after a long task.
      window.IntersectionObserver = class extends Native {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          let held: IntersectionObserverEntry[] | null = null;
          super((changes, observer) => {
            if (held === null) callback(changes, observer);
            else held.push(...changes);
          }, options);
          const flush = release;
          release = () => {
            flush();
            const changes = held;
            held = changes === null ? [] : null;
            if (changes !== null && changes.length > 0) callback(changes, this);
          };
        }
      };
      try {
        hold(start, true);
        const view = open(width);
        hold([...start, { Agent: paragraphs("Case", 26) }, tool("three")], true);
        await expect.poll(() => view.seen(view.header())).toBe(true);
        await frames();
        release();
        view.scroller.scrollTop = 100;
        await frames();
        view.scroller.scrollTop = view.scroller.scrollHeight;
        await frames();
        release();
        await frames();
        expect(view.seen(view.header())).toBe(true);
        expect(view.pinned()).toBeNull();
      } finally {
        window.IntersectionObserver = Native;
      }
    });

    it("the pinned line and the in-timeline status use the same font size, weight, and color", async () => {
      hold(start, true);
      const view = open(width);
      hold([...start, { Agent: paragraphs("Case", 26) }, tool("three")], true);
      await frames();

      // At the bottom, the in-timeline status is fully visible and there is no pinned line.
      view.scroller.scrollTop = view.scroller.scrollHeight;
      await frames();
      await expect.poll(() => view.seen(view.header())).toBe(true);
      expect(view.pinned()).toBeNull();

      const timelineTitle = view.host.querySelector('[data-turn="working"] [data-slot="trace-title"]');
      const timelineLine = view.host.querySelector('[data-turn="working"] [data-slot="trace-line"]');
      expect(timelineTitle).not.toBeNull();
      expect(timelineLine).not.toBeNull();
      const titleStyle = getComputedStyle(timelineTitle!);
      const lineStyle = getComputedStyle(timelineLine!);

      // Scrolled up, the pinned line replaces it.
      view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      view.scroller.scrollTop = 100;
      await expect.poll(() => view.seen(view.pinned())).toBe(true);
      expect(view.anySeen(view.statusBlock())).toBe(false);

      const pinnedTitle = view.host.querySelector('[data-turn="pinned"] [data-slot="trace-title"]');
      const pinnedLine = view.host.querySelector('[data-turn="pinned"] [data-slot="trace-line"]');
      expect(pinnedTitle).not.toBeNull();
      expect(pinnedLine).not.toBeNull();
      const pinnedTitleStyle = getComputedStyle(pinnedTitle!);
      const pinnedLineStyle = getComputedStyle(pinnedLine!);

      // The title text matches exactly: same size, weight, and color.
      expect(pinnedTitleStyle.fontSize).toBe(titleStyle.fontSize);
      expect(pinnedTitleStyle.fontWeight).toBe(titleStyle.fontWeight);
      expect(pinnedTitleStyle.color).toBe(titleStyle.color);

      // The line container matches too.
      expect(pinnedLineStyle.fontSize).toBe(lineStyle.fontSize);
      expect(pinnedLineStyle.color).toBe(lineStyle.color);
    });
  });
}

describe("the waiting request at the end of the conversation", () => {
  const start: Entry[] = [{ User: "Fix the parser" }, { Agent: "Let me look." }];

  it("stands in the timeline, and the composer's notice jumps to it and focuses it", async () => {
    hold([...start, { Agent: paragraphs("Case", 24) }], false, false, [{
      kind: "permission", id: "p", title: "Run the tests?", tool: null,
      options: [{ id: "yes", name: "Allow", kind: "allow_once" }],
    }]);
    const view = open(900);
    await frames();
    const card = view.host.querySelector<HTMLElement>('[data-pending-request="chat"]');
    expect(card).not.toBeNull();
    // Opened at the end, the card is in view at the bottom of the conversation.
    expect(view.seen(card)).toBe(true);

    // Scrolled away, the notice's jump brings the reader back and focuses the card.
    view.scroller.scrollTop = 0;
    await frames();
    expect(view.seen(card)).toBe(false);
    scrollTimelineToEnd("t");
    await frames();
    expect(view.fromEnd()).toBeLessThanOrEqual(1);
    expect(view.host.ownerDocument.activeElement).toBe(card);
  });

  it("keeps a settled request in chronological order across replies and subsequent turns", async () => {
    hold(start, false);
    const view = open(900);
    await frames();
    flushSync(() => useResolvedRequests.getState().settle("t", {
      id: "q", kind: "question", title: "Colour?", outcome: "answered", detail: "Red", afterEntry: start.length,
    }));
    await frames();
    const settled = view.host.querySelector<HTMLElement>('[data-settled-request="q"]');
    expect(settled).not.toBeNull();
    expect(settled!.textContent).toContain("Answered");
    expect(settled!.textContent).toContain("Colour?");
    expect(settled!.textContent).toContain("Red");

    // Subsequent replies and user turns appear after the settled card without erasing it.
    flushSync(() => useAppStore.setState((current) => {
      const detail = current.details["t"]!;
      return { details: { ...current.details, t: { ...detail, entries: [...detail.entries, { Agent: "You chose red." }, { User: "Next turn" }] } } };
    }));
    await frames();
    const kept = view.host.querySelector<HTMLElement>('[data-settled-request="q"]');
    expect(kept).not.toBeNull();
    const rows = [...view.host.querySelectorAll<HTMLElement>("[data-index]")];
    const settledRow = rows.find((row) => row.contains(kept));
    const replyRow = rows.find((row) => row.textContent?.includes("You chose red."));
    expect(settledRow).toBeDefined();
    expect(replyRow).toBeDefined();
    expect(Number(settledRow!.dataset.index)).toBeLessThan(Number(replyRow!.dataset.index));
  });

  it("draws an answer the agent did not wait on as one settled card, not as a quoted message", async () => {
    hold(start, false);
    const view = open(900);
    await frames();
    flushSync(() => useResolvedRequests.getState().settle("t", {
      id: "q", kind: "question", title: "Colour?\nPick one.", outcome: "answered", detail: "Red", afterEntry: start.length,
    }));
    await frames();
    expect(view.host.querySelectorAll("[data-settled-request]").length).toBe(1);

    flushSync(() => useAppStore.setState((current) => {
      const detail = current.details["t"]!;
      const entries: Entry[] = [...detail.entries, { User: "> Colour?\n> Pick one.\n\nRed" }];
      return { details: { ...current.details, t: { ...detail, entries, entryOrigins: [null, null, { kind: "answer" }] } } };
    }));
    await frames();
    const cards = view.host.querySelectorAll<HTMLElement>("[data-settled-request]");
    expect(cards.length).toBe(1);
    expect(cards[0]!.textContent).toContain("Answered · Red");
    expect(view.host.textContent).not.toContain("> Colour?");
    expect(view.host.querySelector('[aria-label="Dismiss"]')).toBeNull();
  });
});

describe("what moves in the conversation", () => {
  const question = (id: string): ThreadState["pending"][number] => ({
    kind: "question", id, title: "Colour?",
    fields: [{ title: "Colour?", field: "c", kind: "Choice", note: null,
      options: ["Red", "Green", "Blue"].map((label) => ({ value: label, label, description: "A colour of its own" })) }],
  });
  /** Answers the question as the card does: settled and taken off in one go. */
  const answer = (id: string) => flushSync(() => {
    useResolvedRequests.getState().settle("t", { id, kind: "question", title: "Colour?", outcome: "answered", detail: "Red", afterEntry: 99 });
    useAppStore.setState((current) => {
      const detail = current.details["t"]!;
      return { details: { t: { ...detail, state: { ...detail.state!, pending: detail.state!.pending.filter((item) => item.id !== id) } } } };
    });
  });
  /** Holds everything that moves under `host` at `ms` into its way. */
  const at = async (host: HTMLElement, ms: number) => {
    for (const moving of host.getAnimations({ subtree: true })) {
      moving.pause();
      moving.currentTime = ms;
    }
    await frames();
  };
  const finish = async (host: HTMLElement) => {
    for (const moving of host.getAnimations({ subtree: true })) if (moving.effect?.getComputedTiming().iterations !== Infinity) moving.finish();
    await frames();
  };

  for (const [name, entries] of [
    ["a long conversation", [{ User: "Fix the parser" }, { Agent: paragraphs("Case", 24) }]],
    ["a short one", [{ User: "Fix the parser" }, { Agent: "Let me look." }]],
  ] as [string, Entry[]][]) {
    it(`turns an answered question into its settled card in place, in ${name}`, async () => {
      hold(entries, true, false, [question("q")]);
      const view = open(900);
      await frames();
      const before = view.host.querySelector('[data-pending-request="chat"]')!.getBoundingClientRect();
      const reply = () => view.host.querySelector('[data-index="1"]')!.getBoundingClientRect().bottom;
      const replyBefore = reply();

      answer("q");
      const settled = view.host.querySelector<HTMLElement>('[data-settled-request="q"]')!;
      await at(view.host, 0);
      const first = settled.getBoundingClientRect();
      expect(first.height).toBeCloseTo(before.height, 0);
      expect(Math.abs(first.top - before.top)).toBeLessThanOrEqual(2);
      // The question is still to be read over it, and only as a picture.
      expect(settled.querySelector("[data-leaving-card]")?.textContent).toContain("Green");
      expect(view.host.querySelector("[data-pending-request]")).toBeNull();
      // A reply that lands meanwhile stays under the card until the card has moved off it.
      expect(getComputedStyle(settled.closest("[data-index]")!).zIndex).toBe("1");

      await at(view.host, 100);
      const halfway = settled.getBoundingClientRect().height;
      expect(halfway).toBeLessThan(before.height - 5);
      await finish(view.host);
      const after = settled.getBoundingClientRect().height;
      expect(halfway).toBeGreaterThan(after + 5);
      expect(settled.querySelector("[data-leaving-card]")).toBeNull();
      expect(view.fromEnd()).toBeLessThanOrEqual(1);
      if (name === "a short one") expect(Math.abs(reply() - replyBefore)).toBeLessThanOrEqual(1);
    });
  }

  it("grows a question in, and shows one that was already waiting at once", async () => {
    hold([{ User: "Fix the parser" }, { Agent: "Let me look." }], true);
    const view = open(900);
    await frames();
    hold([{ User: "Fix the parser" }, { Agent: "Let me look." }], true, false, [question("q")]);
    const place = () => view.host.querySelector('[data-pending-request="chat"]')!.closest('[data-slot="collapsible-content"]')!.getBoundingClientRect().height;
    await at(view.host, 60);
    const partway = place();
    await finish(view.host);
    expect(partway).toBeGreaterThan(0);
    expect(partway).toBeLessThan(place() - 5);
    unmount();

    const again = open(900);
    expect(again.host.querySelector('[data-pending-request="chat"]')!.closest('[data-slot="collapsible-content"]')!.getAnimations()).toEqual([]);
  });

  it("moves the rows below one that grows in the frame it grows, never drawing the two over each other", async () => {
    hold([{ User: "Fix the parser" }, { Agent: paragraphs("Case", 8) }, { User: "Push it" }, { Agent: "On it." }], true);
    const view = open(900);
    await frames();
    const row = (index: number) => view.host.querySelector<HTMLElement>(`[data-index="${index}"]`)!;
    const message = () => row(2).getBoundingClientRect().top;
    const before = message();
    // As code does when its colours arrive.
    const late = document.createElement("div");
    late.style.height = "150px";
    row(1).append(late);
    // Told after the timeline's own observer, of what is about to be painted.
    const painted = await new Promise<{ overlap: number; message: number }>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve({ overlap: row(1).getBoundingClientRect().bottom - row(2).getBoundingClientRect().top, message: message() });
      });
      observer.observe(row(1));
    });
    expect(painted.overlap).toBeLessThanOrEqual(0.5);
    // And what is being read stays where it is.
    expect(Math.abs(painted.message - before)).toBeLessThanOrEqual(1);
  });

  it("closes a dismissed card before taking it out", async () => {
    hold([{ User: "Fix the parser" }, { Agent: "Let me look." }], false);
    const view = open(900);
    answer("q");
    await finish(view.host);
    const card = view.host.querySelector<HTMLElement>('[data-settled-request="q"]')!;
    const whole = card.offsetHeight;
    view.host.querySelector<HTMLElement>('[aria-label="Dismiss"]')!.click();
    await at(view.host, 90);
    expect(card.offsetHeight).toBeGreaterThan(0);
    expect(card.offsetHeight).toBeLessThan(whole);
    await finish(view.host);
    expect(view.host.querySelector('[data-settled-request="q"]')).toBeNull();
  });

  it("fades in a row that arrives, and none of those it opened with", async () => {
    const entries: Entry[] = [{ User: "Fix the parser" }, { Agent: "Let me look." }];
    hold(entries, false);
    const view = open(900);
    const fading = () => [...view.host.querySelectorAll("[data-index]")].filter((row) => row.getAnimations().some((moving) => !(moving instanceof CSSTransition))).map((row) => row.textContent);
    expect(fading()).toEqual([]);
    await frames();
    hold([...entries, { Agent: "Found it." }], false);
    expect(fading()).toHaveLength(1);
    expect(fading()[0]).toContain("Found it.");
  });

  it("closes the status when the turn ends instead of dropping it", async () => {
    const entries: Entry[] = [{ User: "Fix the parser" }, { Agent: paragraphs("Case", 24) }];
    hold(entries, true);
    const view = open(900);
    await frames();
    const status = view.host.querySelector('[data-turn="working"]')!.closest('[data-slot="collapsible-content"]')!;
    const whole = status.getBoundingClientRect().height;
    hold(entries, false);
    await at(view.host, 60);
    expect(status.getBoundingClientRect().height).toBeGreaterThan(5);
    expect(status.getBoundingClientRect().height).toBeLessThan(whole - 5);
    await finish(view.host);
    expect(view.host.querySelector('[data-turn="working"]')).toBeNull();
    expect(view.fromEnd()).toBeLessThanOrEqual(1);
  });
});

describe("scrolling up while the agent works", () => {
  const turns: Entry[] = Array.from({ length: 4 }, (_, at) => [
    { User: `Ask ${at}` }, { Agent: paragraphs(`Turn${at}`, 4) }, tool(`t${at}`),
  ] as Entry[]).flat();

  for (const how of ["wheel", "touch"] as const) {
    it(`keeps a ${how} scroll that an update lands on before its scroll event`, async () => {
      hold(turns, true);
      const view = open(900);
      await frames(20);
      for (let step = 0; step < 6; step += 1) {
        const before = view.scroller.scrollTop;
        if (how === "wheel") view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
        if (how === "touch") view.scroller.dispatchEvent(new Event("touchstart", { bubbles: true }));
        view.scroller.scrollTop = before - 40;
        // At once, as a streamed step can: the scroll event has not fired yet.
        hold([...turns, ...Array.from({ length: step + 1 }, (_, at) => tool(`x${at}`))], true);
        await frames();
        expect(Math.abs(view.scroller.scrollTop - (before - 40))).toBeLessThanOrEqual(2);
      }
    });
  }

  it("keeps the line being read when folded notes leave the page too short for where the view was", async () => {
    const lines = (name: string, count: number): Entry => ({ Agent: Array.from({ length: count }, (_, at) => `${name} ${at + 1}.`).join("\n\n") });
    const said: Entry[] = [{ User: "Go" }, { Agent: paragraphs("Case", 6) }, tool("one"), lines("Part", 50), tool("last")];
    // The closing message is still short; a few more words give it substance, and the update above it folds.
    hold([...said, lines("End", 20)], true);
    const view = open(900);
    await frames(20);
    await view.scrollTo(view.line("End 8.")!, 250);
    const before = view.line("End 8.")!.getBoundingClientRect().top;
    const [top, tall] = [view.scroller.scrollTop, view.scroller.scrollHeight];
    expect(view.fromEnd()).toBeGreaterThan(2);
    hold([...said, lines("End", 25)], false);
    await frames(20);
    expect(view.scroller.scrollHeight).toBeLessThan(tall);
    expect(top).toBeGreaterThan(view.scroller.scrollHeight - view.scroller.clientHeight);
    expect(Math.abs(view.line("End 8.")!.getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
  });
});
