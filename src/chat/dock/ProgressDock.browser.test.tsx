import "@/ui/theme.css";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { ProgressDock } from "./ProgressDock";

afterEach(cleanup);

for (const [width, height] of [[390, 844], [1280, 860]] as const) {
  it(`keeps long tasks and lists inside the composer column at ${width}×${height}`, async () => {
    await page.viewport(width, height);
    const current = "Trace the session update through the host and the composer. ".repeat(6).trim();
    const plan = [
      { text: current, status: "in_progress" },
      ...Array.from({ length: 60 }, (_, i) => ({ text: `Review change ${i}`, status: "pending" })),
    ];
    render(<ProgressDock plan={plan} agents={[]} />);
    const trigger = screen.getByRole("button");
    const label = screen.getByText(current);
    expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
    expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
    expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    expect(screen.queryByRole("list")).toBeNull();

    fireEvent.click(trigger);
    const list = await screen.findByRole("list");
    expect(list.clientHeight).toBeLessThan(height * 0.3);
    expect(getComputedStyle(list).overflowY).toBe("auto");
    list.scrollTop = list.scrollHeight;
    expect(list.scrollTop).toBeGreaterThan(0);
    fireEvent.click(trigger);
    // The list stays mounted while the checklist closes over it.
    await vi.waitFor(() => expect(screen.queryByRole("list")).toBeNull());
  });
}

it("opens a long list at the current step, and follows it unless the reader has scrolled away", async () => {
  await page.viewport(390, 844);
  const plan = (current: number) =>
    Array.from({ length: 40 }, (_, i) => ({
      text: `Step ${i}`,
      status: i < current ? "completed" : i === current ? "in_progress" : "pending",
    }));
  const view = render(<ProgressDock plan={plan(30)} agents={[]} />);
  fireEvent.click(screen.getByRole("button"));
  const list = await screen.findByRole("list");
  const inView = () => {
    const row = list.querySelector("[aria-current=step]")!.getBoundingClientRect();
    const box = list.getBoundingClientRect();
    return row.top >= box.top && row.bottom <= box.bottom;
  };
  expect(inView()).toBe(true);
  expect(list.scrollTop).toBeGreaterThan(0);
  view.rerender(<ProgressDock plan={plan(38)} agents={[]} />);
  expect(inView()).toBe(true);

  // A small scroll with the step still in view is kept.
  list.scrollTop -= 20;
  const nudged = list.scrollTop;
  view.rerender(<ProgressDock plan={plan(38)} agents={[]} />);
  expect(list.scrollTop).toBe(nudged);

  // The same step, pushed down by longer ones above it and then by a narrower window.
  view.rerender(<ProgressDock plan={plan(38).map((step, i) => (i < 38 ? { ...step, text: `${step.text} with a much longer label `.repeat(4) } : step))} agents={[]} />);
  expect(inView()).toBe(true);
  await page.viewport(320, 844);
  await vi.waitFor(() => expect(inView()).toBe(true));
  view.rerender(<ProgressDock plan={plan(38)} agents={[]} />);

  list.scrollTop = 0;
  await new Promise((done) => list.addEventListener("scroll", done, { once: true }));
  view.rerender(<ProgressDock plan={plan(39)} agents={[]} />);
  expect(list.scrollTop).toBe(0);
  // Opened again, it starts at the current step.
  fireEvent.click(screen.getByRole("button"));
  await vi.waitFor(() => expect(screen.queryByRole("list")).toBeNull());
  fireEvent.click(screen.getByRole("button"));
  const again = await screen.findByRole("list");
  expect(again.scrollTop).toBeGreaterThan(0);
});
