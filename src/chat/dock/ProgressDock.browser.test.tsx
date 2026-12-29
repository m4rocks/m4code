import "@/ui/theme.css";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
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
    expect(screen.queryByRole("list")).toBeNull();
  });
}
