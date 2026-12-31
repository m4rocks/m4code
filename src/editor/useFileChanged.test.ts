import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useFileChanged } from "./useFileChanged";

let listeners: Array<(method: string, params: unknown, from: string | null) => void> = [];

vi.mock("@/runtime/boot", () => ({
  subscribeHostEvents: (listener: (method: string, params: unknown, from: string | null) => void) => {
    listeners = [listener];
    return () => {
      listeners = listeners.filter((candidate) => candidate !== listener);
    };
  },
}));

function emitFilesChanged() {
  for (const listener of listeners) {
    listener("event", { type: "filesChanged", root: "/repo", paths: ["a.txt"] }, "h");
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  listeners = [];
});

it("coalesces a burst into one revision after it settles", () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useFileChanged("/repo/a.txt", "h"));
  act(() => {
    emitFilesChanged();
    vi.advanceTimersByTime(100);
    emitFilesChanged();
    vi.advanceTimersByTime(249);
  });
  expect(result.current).toBe(0);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(result.current).toBe(1);
});

it("refreshes periodically while writes keep arriving faster than the settle delay", () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useFileChanged("/repo/a.txt", "h"));
  for (let at = 0; at < 12; at++) {
    act(() => {
      emitFilesChanged();
      vi.advanceTimersByTime(100);
    });
  }
  expect(result.current).toBeGreaterThanOrEqual(1);
});
