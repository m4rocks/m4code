import { describe, expect, it } from "vitest";

import {
  contextLabel,
  contextPercent,
  formatElapsed,
  formatTokens,
  formatToolDuration,
  statusIsBusy,
  statusLabel,
} from "./format.logic";

describe("formatElapsed", () => {
  it("counts seconds under a minute", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(9_400)).toBe("9s");
    expect(formatElapsed(59_999)).toBe("59s");
  });

  it("pads the seconds of a minute or more", () => {
    expect(formatElapsed(60_000)).toBe("1m 00s");
    expect(formatElapsed(65_000)).toBe("1m 05s");
    expect(formatElapsed(3_599_000)).toBe("59m 59s");
  });

  it("switches to hours", () => {
    expect(formatElapsed(3_600_000)).toBe("1h 00m");
    expect(formatElapsed(7_380_000)).toBe("2h 03m");
  });

  it("never shows a negative duration", () => {
    expect(formatElapsed(-5_000)).toBe("0s");
  });
});

describe("formatToolDuration", () => {
  it("shows milliseconds under a second", () => {
    expect(formatToolDuration(840)).toBe("840ms");
    expect(formatToolDuration(0)).toBe("0ms");
  });

  it("shows one decimal second under a minute", () => {
    expect(formatToolDuration(1_240)).toBe("1.2s");
  });

  it("falls back to the elapsed format past a minute", () => {
    expect(formatToolDuration(184_000)).toBe("3m 04s");
  });

  it("has nothing to show for an unknown duration", () => {
    expect(formatToolDuration(null)).toBeNull();
    expect(formatToolDuration(undefined)).toBeNull();
  });
});

describe("formatTokens", () => {
  it("keeps counts under a thousand whole", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(840)).toBe("840");
  });

  it("compacts thousands", () => {
    expect(formatTokens(12_300)).toBe("12.3k");
    expect(formatTokens(123_400)).toBe("123k");
  });

  it("compacts millions", () => {
    expect(formatTokens(1_400_000)).toBe("1.4M");
    expect(formatTokens(2_000_000)).toBe("2.0M");
  });

  it("treats nonsense as zero", () => {
    expect(formatTokens(-4)).toBe("0");
    expect(formatTokens(Number.NaN)).toBe("0");
  });
});

describe("context use", () => {
  it("measures the share of the window", () => {
    expect(contextPercent({ used: 50, size: 200 })).toBe(25);
    expect(contextPercent({ used: 400, size: 200 })).toBe(100);
    expect(contextPercent({ used: 10, size: 0 })).toBe(0);
    expect(contextPercent(null)).toBe(0);
  });

  it("labels used of size", () => {
    expect(contextLabel({ used: 12_300, size: 200_000 })).toBe("12.3k / 200k");
    expect(contextLabel({ used: 10, size: 0 })).toBeNull();
    expect(contextLabel(undefined)).toBeNull();
  });
});

describe("statusLabel", () => {
  it("names every status", () => {
    expect(statusLabel("needsYou")).toBe("Needs you");
    expect(statusLabel("working")).toBe("Working");
    expect(statusLabel("limited")).toBe("Limited");
  });

  it("knows which statuses are busy", () => {
    expect(statusIsBusy("working")).toBe(true);
    expect(statusIsBusy("starting")).toBe(true);
    expect(statusIsBusy("idle")).toBe(false);
    expect(statusIsBusy(undefined)).toBe(false);
  });
});
