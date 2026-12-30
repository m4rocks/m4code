import { afterEach, expect, test, vi } from "vite-plus/test";

import { WORKING_MARK } from "@/components/workingMark";
import "@/ui/theme.css";

import { runLoopsOnBeat } from "./loopBeat";

const frame = () => new Promise((done) => requestAnimationFrame(done));
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

runLoopsOnBeat();
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function started(style: (element: HTMLElement) => void): Promise<Animation> {
  const element = document.createElement("div");
  element.textContent = "Working";
  style(element);
  const start = new Promise((done) => element.addEventListener("animationstart", done, { once: true }));
  document.body.append(element);
  await start;
  await wait(30);
  return element.getAnimations()[0]!;
}

test("every loop moves in the same few frames, not on each one", async () => {
  const loops: Animation[] = [];
  for (const name of ["animate-spin", "animate-pulse", "shimmer", "skeleton", WORKING_MARK.motion]) {
    loops.push(await started((element) => (element.className = name)));
  }
  await wait(200);
  const seen = new Set<unknown>();
  for (const end = performance.now() + 1000; performance.now() < end; await frame()) {
    const times = new Set(loops.map((loop) => loop.currentTime));
    expect(times.size).toBe(1);
    for (const time of times) seen.add(time);
  }
  expect(seen.size).toBeGreaterThan(5);
  expect(seen.size).toBeLessThanOrEqual(14);
});

test("the timer stops with the last loop and starts again with the next", async () => {
  await wait(200);
  const start = vi.spyOn(globalThis, "setInterval");
  const stop = vi.spyOn(globalThis, "clearInterval");
  const first = await started((element) => (element.className = "animate-spin"));
  expect(start).toHaveBeenCalledTimes(1);
  document.body.replaceChildren();
  await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  expect(first.playState).toBe("idle");
  await started((element) => (element.className = "animate-spin"));
  expect(start).toHaveBeenCalledTimes(2);
});

test("an animation that plays once is left alone", async () => {
  const once = await started((element) => (element.style.animation = "enter 300ms"));
  expect(once.playState).toBe("running");
});
