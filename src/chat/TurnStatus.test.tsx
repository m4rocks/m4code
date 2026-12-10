import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useTurnClock } from "./TurnStatus";

describe("useTurnClock", () => {
  it("settles when a turn ends and the host clears its start", () => {
    const { result, rerender } = renderHook(({ busy, startedAt }) => useTurnClock(busy, startedAt), {
      initialProps: { busy: true, startedAt: 1_000 as number | null },
    });
    // The host sends `working` with a start, then `idle` with none: that render must not loop.
    rerender({ busy: false, startedAt: null });
    expect(result.current.lastTurnMs).toBeNull();
    rerender({ busy: true, startedAt: 5_000 });
    expect(result.current.lastTurnMs).toBeNull();
  });

  it("schedules no interval on an idle thread that has not started a turn", () => {
    const spy = vi.spyOn(window, "setInterval");
    const { unmount } = renderHook(() => useTurnClock(false, null));
    expect(spy).not.toHaveBeenCalled();
    unmount();
    spy.mockRestore();
  });
});
