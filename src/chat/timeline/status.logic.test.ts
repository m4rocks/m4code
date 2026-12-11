import { describe, expect, it } from "vite-plus/test";

import { formatDuration, turnIsRunning } from "./status.logic";

/** The number in a turn's header ("Working for 42s", "Worked for 1m 3s") is the old app's `format_duration`. */

describe("formatDuration", () => {
  it("rounds a turn under a second up to the marker", () => {
    expect(formatDuration(0)).toBe("<1s");
    expect(formatDuration(999)).toBe("<1s");
  });

  it("counts whole seconds under a minute", () => {
    expect(formatDuration(1_000)).toBe("1s");
    expect(formatDuration(42_400)).toBe("42s");
    expect(formatDuration(59_999)).toBe("59s");
  });

  it("names both units past a minute, without padding", () => {
    expect(formatDuration(60_000)).toBe("1m 0s");
    expect(formatDuration(72_000)).toBe("1m 12s");
    expect(formatDuration(3_600_000)).toBe("60m 0s");
  });

  it("never shows a negative duration", () => {
    expect(formatDuration(-9_000)).toBe("<1s");
  });
});

describe("turnIsRunning", () => {
  it("counts a turn waiting on the user as still running", () => {
    expect(turnIsRunning("needsYou", 1_000)).toBe(true);
  });

  it("follows the status while the host has not stamped the turn", () => {
    expect(turnIsRunning("working", null)).toBe(true);
    expect(turnIsRunning("starting", undefined)).toBe(true);
  });

  it("is over once the status is idle and the turn's stamp is cleared", () => {
    expect(turnIsRunning("idle", null)).toBe(false);
    expect(turnIsRunning("needsYou", null)).toBe(false);
  });
});
