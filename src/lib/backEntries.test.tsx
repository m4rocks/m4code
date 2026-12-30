import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { pushHistoryEntry, useBackCloses, useBackSteps } from "./backEntries";

/** A history that moves the way a browser's does: going back answers later, with a `popstate`. */
let entries: unknown[] = [];
let at = 0;

beforeEach(() => {
  vi.useFakeTimers();
  entries = [null];
  at = 0;
  vi.spyOn(window.history, "state", "get").mockImplementation(() => entries[at]);
  vi.spyOn(window.history, "pushState").mockImplementation((state) => {
    entries = [...entries.slice(0, at + 1), state];
    at += 1;
  });
  vi.spyOn(window.history, "replaceState").mockImplementation((state) => {
    entries[at] = state;
  });
  vi.spyOn(window.history, "back").mockImplementation(() => {
    setTimeout(() => {
      if (at === 0) return;
      at -= 1;
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
  });
});

afterEach(() => {
  cleanup();
  vi.runAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const settle = () => act(() => void vi.runAllTimers());
const back = () => {
  window.history.back();
  settle();
};

function Sheet({ open, onBack }: { open: boolean; onBack: () => void }) {
  useBackCloses(open, onBack);
  return null;
}

describe("useBackCloses", () => {
  it("closes the newest sheet first, and keeps those steps from the page", () => {
    const page = vi.fn();
    window.addEventListener("popstate", page);
    const outer = vi.fn();
    const inner = vi.fn();
    render(<><Sheet open onBack={outer} /><Sheet open onBack={inner} /></>);
    back();
    expect([outer.mock.calls.length, inner.mock.calls.length]).toEqual([0, 1]);
    back();
    expect([outer.mock.calls.length, inner.mock.calls.length]).toEqual([1, 1]);
    expect(page).not.toHaveBeenCalled();
    expect(at).toBe(0);
    window.removeEventListener("popstate", page);
  });

  it("keeps a page above a pane and dismisses a multi-level path before the pane", () => {
    const pane = vi.fn();
    const step = vi.fn();
    function Path({ depth }: { depth: number }) {
      useBackSteps(depth, step);
      return null;
    }
    const view = (depth: number) => <><Sheet open onBack={pane} /><Path depth={depth} /></>;
    const mounted = render(view(0));
    mounted.rerender(view(2));
    pushHistoryEntry({ m4codeSettings: "general" });
    pushHistoryEntry({ m4codeSettings: "about" });
    back();
    back();
    expect(step).not.toHaveBeenCalled();
    back();
    mounted.rerender(view(1));
    expect(step).toHaveBeenCalledTimes(1);
    back();
    mounted.rerender(view(0));
    expect(step).toHaveBeenCalledTimes(2);
    expect(pane).not.toHaveBeenCalled();
    back();
    expect(pane).toHaveBeenCalledOnce();
    expect(at).toBe(0);
  });

  it("takes its entry along when it closes another way", () => {
    const page = vi.fn();
    window.addEventListener("popstate", page);
    const view = render(<Sheet open onBack={vi.fn()} />);
    expect(at).toBe(1);
    view.rerender(<Sheet open={false} onBack={vi.fn()} />);
    settle();
    expect(at).toBe(0);
    expect(page).not.toHaveBeenCalled();
    window.removeEventListener("popstate", page);
  });

  it("hands its entry to a page opened from it", () => {
    const view = render(<Sheet open onBack={vi.fn()} />);
    view.rerender(<Sheet open={false} onBack={vi.fn()} />);
    pushHistoryEntry({ m4codeNav: "overlay" });
    settle();
    expect(entries.slice(0, at + 1)).toEqual([null, { m4codeNav: "overlay", m4codePosition: 1 }]);
  });

  it("skips the entry a page was opened over before the sheet closed", () => {
    const view = render(<Sheet open onBack={vi.fn()} />);
    pushHistoryEntry({ m4codeSettings: "general" });
    view.rerender(<Sheet open={false} onBack={vi.fn()} />);
    settle();
    expect(at).toBe(2);
    back();
    expect(at).toBe(0);
  });
});
