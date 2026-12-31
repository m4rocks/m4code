import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { sendOff } from "./sendOff";

interface Pending {
  resolve: () => void;
}

const originalRect = Element.prototype.getBoundingClientRect;
const originalAnimate = Element.prototype.animate;
let pending: Pending[] = [];

function finishAnimations(): void {
  const list = pending;
  pending = [];
  for (const item of list) item.resolve();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  pending = [];
  Element.prototype.getBoundingClientRect = function rect() {
    return { x: 0, y: 0, top: 0, left: 0, right: 120, bottom: 40, width: 120, height: 40, toJSON: () => ({}) } as DOMRect;
  };
  Element.prototype.animate = function animate() {
    let resolve!: () => void;
    const finished = new Promise<void>((done) => {
      resolve = done;
    });
    pending.push({ resolve });
    return { finished, cancel: vi.fn() } as unknown as Animation;
  };
  document.body.innerHTML = `
    <div aria-label="Sessions">
      <div data-session-group><div data-session-id="live">Row</div></div>
      <div data-shelf="closed"></div>
    </div>
  `;
});

afterEach(() => {
  vi.useRealTimers();
  Element.prototype.getBoundingClientRect = originalRect;
  Element.prototype.animate = originalAnimate;
  document.body.replaceChildren();
});

it("does not let an earlier flight's fallback timeout land a newer flight for the same session", async () => {
  const firstLanded = vi.fn();
  sendOff("live", "closed", firstLanded);
  finishAnimations();
  await Promise.resolve();
  await Promise.resolve();
  expect(firstLanded).toHaveBeenCalledTimes(1);

  // A second flight starts while the first flight's fallback timer is still pending.
  vi.advanceTimersByTime(500);
  const secondLanded = vi.fn();
  sendOff("live", "closed", secondLanded);
  // Past the first flight's fallback deadline, but not the second flight's.
  vi.advanceTimersByTime(600);
  expect(secondLanded).not.toHaveBeenCalled();

  finishAnimations();
  await Promise.resolve();
  await Promise.resolve();
  expect(secondLanded).toHaveBeenCalledTimes(1);
});
