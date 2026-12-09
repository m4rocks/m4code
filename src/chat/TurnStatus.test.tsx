import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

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
});
