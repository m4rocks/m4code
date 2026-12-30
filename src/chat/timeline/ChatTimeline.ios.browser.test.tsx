import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import { api } from "@/runtime/api";
import { useAppStore, type ThreadDetails } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { ChatTimeline } from "./ChatTimeline";
import "@/ui/theme.css";

// In a file of its own: the virtualizer asks once per page whether it runs on an iPhone, where it holds its corrections
// back until a touch and its fling are over.
Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15" });

let unmount = () => {};
afterEach(() => {
  unmount();
  vi.restoreAllMocks();
  useAppStore.setState({ details: {} });
});

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const words = "The loop reads until the closing quote and leaves the way a finished string does. ";
/** Three screenshots over the text, as a report has them: two wide and one tall. */
const images = (at: number) => ["wide", "tall", "wide"].map((shape, which) => `![shot](/app/${at}-${which}-${shape}.svg)`).join("\n\n");
const picture = (path: string) => new Blob([`<svg xmlns="http://www.w3.org/2000/svg" ${path.includes("wide") ? 'width="1280" height="720"' : 'width="390" height="844"'}/>`], { type: "image/svg+xml" });
const conversation = (pictured: boolean): Entry[] => Array.from({ length: 40 }, (_, at): Entry[] => [
  { User: `Question ${at}` },
  { Tool: { id: `t${at}`, title: `Run ${at}`, kind: "execute", status: "Done", content: [], locations: [], subagent: null } },
  { Agent: `${pictured && at % 3 === 0 ? images(at) : "```\ncode\n```"}\n\nCase ${at}. ${words.repeat(4 + (at % 5) * 2)}\n\n- one\n- two\n- three` },
]).flat();

function hold(entries: Entry[]) {
  const state = {
    plan: [], commands: [], config: [], modes: [], mode: null, pending: [], queued: [], checkpoints: [], turnStartedAt: 1_000,
    turns: [{ entryIndex: 0, startedAt: 1_000, endedAt: null }], configErrors: [], attachedGithub: [], linkedSessions: [],
  } as unknown as ThreadDetails["state"];
  flushSync(() => useAppStore.setState({ details: { t: { entries, state } } }));
}

for (const name of ["nothing changes", "images are on the way", "images arrive in the message being read", "the agent goes on working", "a row above the view grows late"] as const) {
  it(`moves the conversation only as far as the finger does while ${name}`, async () => {
    const entries = conversation(name.startsWith("images"));
    // The images come once the reader is at the text under them.
    const waiting: (() => void)[] = [];
    const slow = name === "images arrive in the message being read";
    vi.spyOn(api, "downloadImageFile").mockImplementation((path) => new Promise((done) => {
      if (slow) waiting.push(() => done(picture(path)));
      else setTimeout(() => done(picture(path)), 700);
    }));
    hold(entries);
    const host = document.body.appendChild(document.createElement("div"));
    host.style.cssText = "position:fixed;top:0;left:0;width:390px;height:600px;display:flex;flex-direction:column";
    const root = createRoot(host);
    unmount = () => { root.unmount(); host.remove(); };
    flushSync(() => root.render(
      <QueryClientProvider client={new QueryClient()}><TooltipProvider><ChatTimeline threadId="t" /></TooltipProvider></QueryClientProvider>,
    ));
    const scroller = host.querySelector<HTMLElement>('[aria-label="Conversation"]')!;
    for (let at = 0; at < 20; at += 1) await frame();

    /** Where each line of text in view stands. */
    const lines = () => new Map([...host.querySelectorAll<HTMLElement>("[data-index] :is(p, li)")]
      .filter((line) => line.querySelector("img, button") === null)
      .map((line) => [line, line.getBoundingClientRect().top] as const)
      .filter(([, top]) => top > 0 && top < 600));
    const moves = (before: Map<HTMLElement, number>) => [...lines()].filter(([line]) => before.has(line)).map(([line, top]) => Math.round(top - before.get(line)!));
    const jumps: string[] = [];
    scroller.dispatchEvent(new Event("touchstart", { bubbles: true }));
    for (let at = 0; at < (slow ? 400 : 150); at += 1) {
      const before = lines();
      const step = slow ? 8 : 30;
      scroller.scrollTop -= step;
      if (at % 10 === 5 && name === "the agent goes on working") hold([...entries, { Agent: `Newest ${"word ".repeat(at)}` }]);
      if (at % 10 === 5 && name === "a row above the view grows late") {
        const above = [...host.querySelectorAll<HTMLElement>("[data-index]")].filter((row) => row.getBoundingClientRect().bottom < 0).at(-1)!;
        (above.firstElementChild as HTMLElement).style.paddingBottom = "120px";
      }
      await frame();
      await frame();
      const reading = [...host.querySelectorAll<HTMLElement>("[data-index]")].find((row) => row.getBoundingClientRect().top < -150 && row.getBoundingClientRect().bottom > 150);
      const shown = /Case (\d+)/.exec(reading?.textContent ?? "");
      if (slow && shown !== null && Number(shown[1]) % 3 === 0) waiting.splice(0).forEach((arrive) => arrive());
      const moved = moves(before);
      if (moved.some((by) => Math.abs(by - step) > 2)) jumps.push(`${at}: ${moved.join(",")}`);
    }
    scroller.dispatchEvent(new Event("touchend", { bubbles: true }));
    const before = lines();
    for (let at = 0; at < 30; at += 1) await frame();
    expect({ jumps, settled: moves(before).filter((by) => Math.abs(by) > 2) }).toEqual({ jumps: [], settled: [] });
  }, 40_000);
}
