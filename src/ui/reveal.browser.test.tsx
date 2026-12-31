import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { ReactNode } from "react";
import { afterEach, expect, it } from "vite-plus/test";

import { Reveal } from "./reveal";
import "@/ui/theme.css";

let root: Root;
let host: HTMLElement;
afterEach(() => {
  root.unmount();
  host.remove();
});

function mount(children: ReactNode) {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  show(children);
}
const show = (children: ReactNode) => flushSync(() => root.render(<><Reveal>{children}</Reveal><p>below</p></>));
const below = () => host.querySelector("p")!.getBoundingClientRect().top - host.getBoundingClientRect().top;
const frames = async (count = 3) => {
  for (let at = 0; at < count; at += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
};
const box = <div style={{ height: 300 }}><button type="button">Press</button></div>;

/** Every animation the page has going, held at `ms`. */
async function at(ms: number) {
  const moving = host.getAnimations({ subtree: true });
  for (const animation of moving) {
    animation.pause();
    animation.currentTime = ms;
  }
  await frames();
  return moving;
}

it("shows what is there from the start at once", () => {
  mount(box);
  expect(host.getAnimations({ subtree: true })).toEqual([]);
  expect(below()).toBe(300);
});

it("pushes what is below it as it grows, and pulls it back as it closes over what it held", async () => {
  mount(null);
  await frames();
  expect(below()).toBe(0);

  show(box);
  const growing = await at(80);
  expect(below()).toBeGreaterThan(0);
  expect(below()).toBeLessThan(300);
  growing.forEach((animation) => animation.finish());
  await frames();
  expect(below()).toBe(300);

  show(null);
  const closing = await at(80);
  expect(below()).toBeGreaterThan(0);
  expect(below()).toBeLessThan(300);
  // Still there to be seen, and no longer there to be pressed.
  expect(host.querySelector("button")!.closest("[inert]")).not.toBeNull();
  closing.forEach((animation) => animation.finish());
  await frames();
  expect(below()).toBe(0);
  expect(host.querySelector("button")).toBeNull();
});

it("clips its contents only while it moves, so a sticky header or focus ring inside is whole once it is open", async () => {
  mount(null);
  await frames();
  show(box);
  const content = host.querySelector('[data-slot="collapsible-content"]')!;
  const growing = await at(80);
  expect(getComputedStyle(content).overflow).toBe("hidden");
  growing.forEach((animation) => animation.finish());
  await frames();
  expect(getComputedStyle(content).overflow).toBe("visible");
});

it("closes over the latest content it showed, not what it opened with", async () => {
  mount(null);
  await frames();
  show(<div style={{ height: 300 }}><button type="button">First</button></div>);
  await frames();
  show(<div style={{ height: 300 }}><button type="button">Second</button></div>);
  await frames();
  show(null);
  const closing = await at(80);
  expect(host.querySelector("button")?.textContent).toBe("Second");
  closing.forEach((animation) => animation.finish());
  await frames();
  expect(host.querySelector("button")).toBeNull();
});

it("plays the entrances the components ask for", () => {
  mount(<div className="fade-in-0 zoom-in-95 slide-in-from-bottom-2 animate-in duration-200"><b className="animate-in">inside</b></div>);
  const [outer, inner] = [host.querySelector(".zoom-in-95")!, host.querySelector("b")!];
  const [entrance] = outer.getAnimations();
  expect(entrance?.effect?.getTiming().duration).toBe(200);
  entrance!.pause();
  entrance!.currentTime = 0;
  expect(getComputedStyle(outer).opacity).toBe("0");
  expect(getComputedStyle(outer).transform).toBe("matrix(0.95, 0, 0, 0.95, 0, 8)");
  // What the outer one starts from is its own.
  expect(getComputedStyle(inner).getPropertyValue("--motion-opacity").trim()).toBe("1");
});
