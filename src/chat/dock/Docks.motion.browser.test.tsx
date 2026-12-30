import "@/ui/theme.css";

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import type { PlanItem } from "@/protocol/PlanItem";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadState } from "@/protocol/ThreadState";
import { useAppStore } from "@/runtime/store";

import { ProgressDock, SessionProgress } from "./ProgressDock";
import { QueueDock } from "./QueueDock";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  useAppStore.setState({ threads: {}, harnesses: [] });
});

/** The animation of `name` on the element. Each test's point is that it exists at all. */
function animationFor(element: HTMLElement, name: string): CSSAnimation {
  const animation = element.getAnimations().find((candidate) => (candidate as CSSAnimation).animationName === name) as
    | CSSAnimation
    | undefined;
  expect(animation).toBeDefined();
  return animation!;
}

/**
 * The element's height as the animation plays, sampled at fractions of its own duration: paused and seeked, so the
 * samples are exact. The last fraction stays inside the animation — at its exact end a fill-none animation stops
 * applying and the height would read as the natural one again.
 */
function heightsAt(element: HTMLElement, animation: CSSAnimation, fractions: number[]): number[] {
  const duration = Number((animation.effect as KeyframeEffect).getTiming().duration);
  animation.pause();
  return fractions.map((fraction) => {
    animation.currentTime = fraction * duration;
    return element.getBoundingClientRect().height;
  });
}

/**
 * Two frames. Radix lifts its guard against a mount animation on the first frame after mounting, so a close in the
 * same frame as the mount would not play; everything here closes at least a frame after it opened.
 */
const nextFrame = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

/** The collapsible content that is open: the dock's own Reveal, not the checklist inside it. */
function openContent(): HTMLElement {
  const content = [...document.querySelectorAll<HTMLElement>('[data-slot="collapsible-content"]')].find(
    (element) => element.dataset.state === "open",
  );
  expect(content).toBeDefined();
  return content!;
}

const plan: PlanItem[] = [
  { text: "Trace the update", status: "completed" },
  { text: "Fix the composer", status: "in_progress" },
  { text: "Run the checks", status: "pending" },
];

const working = { plan, turnStartedAt: 1 } as unknown as ThreadState;

const message = (id: string, text: string): QueuedMessage => ({ id, text, attachments: [], createdAt: 1 });

it("grows the checklist open instead of popping it", () => {
  render(<ProgressDock plan={plan} agents={[]} />);
  const content = document.querySelector<HTMLElement>('[data-slot="collapsible-content"]')!;
  fireEvent.click(screen.getByRole("button"));
  const opening = animationFor(content, "accordion-down");
  const [start, mid, near] = heightsAt(content, opening, [0, 0.5, 0.95]);
  expect(start).toBeLessThan(1);
  expect(mid).toBeGreaterThan(0);
  expect(mid).toBeLessThan(near);
  opening.finish();
  const full = content.getBoundingClientRect().height;
  expect(near).toBeGreaterThan(full / 2);
  expect(near).toBeLessThanOrEqual(full + 1);
  expect(screen.getByRole("list")).toBeTruthy();
});

it("closes the checklist over its steps instead of dropping them", async () => {
  render(<ProgressDock plan={plan} agents={[]} />);
  const content = document.querySelector<HTMLElement>('[data-slot="collapsible-content"]')!;
  const trigger = screen.getByRole("button");
  fireEvent.click(trigger);
  animationFor(content, "accordion-down").finish();
  fireEvent.click(trigger);
  const closing = animationFor(content, "accordion-up");
  const [from, mid, near] = heightsAt(content, closing, [0, 0.5, 0.95]);
  expect(from).toBeGreaterThan(0);
  expect(mid).toBeGreaterThan(0);
  expect(mid).toBeLessThan(from);
  expect(near).toBeLessThan(mid);
  closing.currentTime = 0;
  closing.play();
  await waitFor(() => expect(screen.queryByRole("list")).toBeNull());
});

it("grows the progress dock in when there is work to show", () => {
  const view = render(<SessionProgress threadId="t1" state={null} />);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<SessionProgress threadId="t1" state={working} />);
  const content = openContent();
  const growing = animationFor(content, "accordion-down");
  const [start, mid, near] = heightsAt(content, growing, [0, 0.5, 0.95]);
  expect(start).toBeLessThan(1);
  expect(mid).toBeGreaterThan(0);
  expect(mid).toBeLessThan(near);
  growing.finish();
  expect(screen.getByRole("button")).toBeTruthy();
});

it("closes the progress dock over itself when the work ends", async () => {
  const view = render(<SessionProgress threadId="t1" state={working} />);
  const content = openContent();
  expect(content.getBoundingClientRect().height).toBeGreaterThan(0);
  await nextFrame();
  view.rerender(<SessionProgress threadId="t1" state={null} />);
  const closing = animationFor(content, "accordion-up");
  const [from, mid, near] = heightsAt(content, closing, [0, 0.5, 0.95]);
  expect(from).toBeGreaterThan(0);
  expect(mid).toBeGreaterThan(0);
  expect(mid).toBeLessThan(from);
  expect(near).toBeLessThan(mid);
  // Closing over the last of it: a picture, nothing in it can be clicked.
  expect(content.inert).toBe(true);
  closing.currentTime = 0;
  closing.play();
  await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
});

it("closes a removed queue row over itself and slides the rows below up", async () => {
  const view = render(
    <QueueDock threadId="t1" running={false} queued={[message("a", "First"), message("b", "Second"), message("c", "Third")]} />,
  );
  const rowB = document.querySelector<HTMLElement>('[data-queue-row="b"]')!;
  const rowC = document.querySelector<HTMLElement>('[data-queue-row="c"]')!;
  const topOfC = () => rowC.getBoundingClientRect().top;
  await nextFrame();
  const before = topOfC();
  view.rerender(<QueueDock threadId="t1" running={false} queued={[message("a", "First"), message("c", "Third")]} />);
  const contentB = rowB.querySelector<HTMLElement>('[data-slot="collapsible-content"]')!;
  const closing = animationFor(contentB, "accordion-up");
  closing.pause();
  closing.currentTime = 0;
  const full = contentB.getBoundingClientRect().height;
  const startTop = topOfC();
  closing.currentTime = 100;
  const mid = contentB.getBoundingClientRect().height;
  const midTop = topOfC();
  closing.currentTime = 190;
  const endTop = topOfC();
  expect(full).toBeGreaterThan(0);
  expect(mid).toBeGreaterThan(0);
  expect(mid).toBeLessThan(full);
  // The row below rides up while the leaving row closes, not after it has gone.
  expect(Math.abs(startTop - before)).toBeLessThan(1);
  expect(midTop).toBeLessThan(startTop);
  expect(midTop).toBeGreaterThan(endTop);
  // A leaving row is a picture: nothing in it can be clicked.
  expect(contentB.inert).toBe(true);
  // What is left renumbers at once.
  expect(within(rowC).getByText("2")).toBeTruthy();
  closing.currentTime = 0;
  closing.play();
  await waitFor(() => expect(document.querySelector('[data-queue-row="b"]')).toBeNull());
});

it("closes several rows at once and takes a row back under the same id", async () => {
  const view = render(
    <QueueDock threadId="t1" running={false} queued={["a", "b", "c", "d"].map((id) => message(id, `Message ${id}`))} />,
  );
  await nextFrame();
  view.rerender(
    <QueueDock threadId="t1" running={false} queued={[message("a", "Message a"), message("d", "Message d")]} />,
  );
  // Both leaving rows close rather than vanish.
  animationFor(document.querySelector<HTMLElement>('[data-queue-row="b"] [data-slot="collapsible-content"]')!, "accordion-up");
  animationFor(document.querySelector<HTMLElement>('[data-queue-row="c"] [data-slot="collapsible-content"]')!, "accordion-up");
  await waitFor(() => {
    expect(document.querySelector('[data-queue-row="b"]')).toBeNull();
    expect(document.querySelector('[data-queue-row="c"]')).toBeNull();
  });
  expect(within(document.querySelector<HTMLElement>('[data-queue-row="d"]')!).getByText("2")).toBeTruthy();
  // A row coming back under the same id returns to its place in the queue, numbered again.
  view.rerender(
    <QueueDock
      threadId="t1"
      running={false}
      queued={[message("a", "Message a"), message("b", "Message b"), message("d", "Message d")]}
    />,
  );
  const rowB = document.querySelector<HTMLElement>('[data-queue-row="b"]')!;
  expect(within(rowB).getByText("Message b")).toBeTruthy();
  expect(within(rowB).getByText("2")).toBeTruthy();
  const ids = [...document.querySelectorAll("[data-queue-row]")].map((row) => row.getAttribute("data-queue-row"));
  expect(ids).toEqual(["a", "b", "d"]);
});

it("shows what a session opens with from the first frame, with nothing animating", () => {
  render(<SessionProgress threadId="t1" state={working} />);
  const dock = openContent();
  expect(dock.getBoundingClientRect().height).toBeGreaterThan(0);
  expect(dock.getAnimations().map((animation) => (animation as CSSAnimation).animationName)).not.toContain("accordion-down");
  render(<QueueDock threadId="t1" running={false} queued={[message("a", "First"), message("b", "Second")]} />);
  for (const row of document.querySelectorAll<HTMLElement>("[data-queue-row]")) {
    const names = row.getAnimations({ subtree: true }).map((animation) => (animation as CSSAnimation).animationName);
    expect(names).not.toContain("enter");
    expect(names).not.toContain("accordion-down");
  }
});

it("grows a message joining the queue in, and leaves it be when the tray is opened again", async () => {
  const view = render(<QueueDock threadId="t1" running={false} queued={[message("a", "First")]} />);
  await nextFrame();
  view.rerender(<QueueDock threadId="t1" running={false} queued={[message("a", "First"), message("b", "Second")]} />);
  const row = () => document.querySelector<HTMLElement>('[data-queue-row="b"]')!;
  const growing = animationFor(row(), "shelf-open");
  growing.pause();
  growing.currentTime = 60;
  const partway = row().getBoundingClientRect().height;
  growing.finish();
  await waitFor(() => expect(row().getAnimations()).toEqual([]));
  expect(partway).toBeGreaterThan(0);
  expect(partway).toBeLessThan(row().getBoundingClientRect().height - 5);

  const tray = document.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!;
  tray.click();
  await waitFor(() => expect(row()).toBeNull());
  tray.click();
  await waitFor(() => expect(row()).not.toBeNull());
  expect(row().getAnimations()).toEqual([]);
});

it("follows the queue's own order when it changes, beside a row that is leaving", async () => {
  const queue = (...ids: string[]) => <QueueDock threadId="t1" running={false} queued={ids.map((id) => message(id, `Message ${id}`))} />;
  const shown = () => [...document.querySelectorAll("[data-queue-row]")].map((row) => row.getAttribute("data-queue-row"));
  const view = render(queue("a", "b", "c"));
  await nextFrame();
  view.rerender(queue("c", "a"));
  expect(shown().filter((id) => id !== "b")).toEqual(["c", "a"]);
  expect(shown()).toContain("b");
  await waitFor(() => expect(shown()).toEqual(["c", "a"]));
});
