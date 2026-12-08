import { describe, expect, it } from "vitest";

import {
  firstLine,
  formatCost,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelative,
  formatResetIn,
  formatTokens,
  pathTail,
} from "./format.logic";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("formatTokens", () => {
  it("keeps small counts as digits", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(842)).toBe("842");
  });

  it("scales thousands and millions with one decimal below a hundred", () => {
    expect(formatTokens(1_000)).toBe("1k");
    expect(formatTokens(12_340)).toBe("12.3k");
    expect(formatTokens(123_400)).toBe("123k");
    expect(formatTokens(1_400_000)).toBe("1.4M");
    expect(formatTokens(2_500_000_000)).toBe("2.5B");
  });

  it("never shows a negative count", () => {
    expect(formatTokens(-20)).toBe("0");
  });
});

describe("formatCost", () => {
  it("has no answer without a price", () => {
    expect(formatCost(null)).toBeNull();
  });

  it("keeps cents readable", () => {
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.004)).toBe("<$0.01");
    expect(formatCost(0.42)).toBe("$0.42");
    expect(formatCost(12.345)).toBe("$12.35");
  });

  it("rounds whole dollars above a hundred", () => {
    expect(formatCost(1234.5)).toBe("$1,235");
  });
});

describe("formatPercent", () => {
  it("rounds a fraction to a percentage", () => {
    expect(formatPercent(0.423)).toBe("42%");
  });

  it("clamps outside the range", () => {
    expect(formatPercent(-1)).toBe("0%");
    expect(formatPercent(4)).toBe("100%");
  });

  it("returns null when there is no share yet", () => {
    expect(formatPercent(null)).toBeNull();
  });
});

describe("formatDuration", () => {
  it("counts seconds, minutes, hours and days", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(12 * MINUTE)).toBe("12m");
    expect(formatDuration(HOUR + 5 * MINUTE)).toBe("1h 5m");
    expect(formatDuration(4 * HOUR)).toBe("4h");
    expect(formatDuration(3 * DAY)).toBe("3d");
    expect(formatDuration(3 * DAY + 4 * HOUR)).toBe("3d 4h");
  });

  it("says now for a span that has already passed", () => {
    expect(formatDuration(0)).toBe("now");
    expect(formatDuration(-5)).toBe("now");
  });
});

describe("formatResetIn", () => {
  const now = Date.UTC(2025, 10, 3, 12, 0, 0);

  it("is null when the host did not say when", () => {
    expect(formatResetIn(null, now)).toBeNull();
  });

  it("counts down to the reset", () => {
    expect(formatResetIn(now + 2 * HOUR + 5 * MINUTE, now)).toBe("2h 5m");
  });

  it("says now once the window has reopened", () => {
    expect(formatResetIn(now - 1, now)).toBe("now");
  });
});

describe("formatRelative", () => {
  const now = Date.UTC(2025, 10, 3, 12, 0, 0);

  it("reads as just now for the last moment", () => {
    expect(formatRelative(now - 5_000, now)).toBe("just now");
  });

  it("moves through minutes, hours and days", () => {
    expect(formatRelative(now - 3 * MINUTE, now)).toBe("3m ago");
    expect(formatRelative(now - 5 * HOUR, now)).toBe("5h ago");
    expect(formatRelative(now - 2 * DAY, now)).toBe("2d ago");
  });

  it("falls back to a date past a week", () => {
    expect(formatRelative(Date.UTC(2025, 9, 20, 9, 0, 0), now)).toBe("Oct 20");
    expect(formatRelative(Date.UTC(2024, 9, 20, 9, 0, 0), now)).toBe("Oct 20, 2024");
  });
});

describe("formatDateTime", () => {
  it("writes the reader's own clock", () => {
    expect(formatDateTime(new Date(2025, 9, 20, 9, 5).getTime())).toBe("Oct 20, 2025 09:05");
  });
});

describe("firstLine", () => {
  it("takes the first line with content on it", () => {
    expect(firstLine("first\nsecond")).toBe("first");
    expect(firstLine("\n  \n  padded  \nlast")).toBe("padded");
  });

  it("is empty for an empty prompt", () => {
    expect(firstLine("   \n\n")).toBe("");
  });
});

describe("pathTail", () => {
  it("keeps short paths whole", () => {
    expect(pathTail("m4code", 2)).toBe("m4code");
    expect(pathTail("m4rocks/m4code", 2)).toBe("m4rocks/m4code");
  });

  it("elides the head of a long path", () => {
    expect(pathTail("/home/m4rocks/Developer/m4code", 2)).toBe("…/Developer/m4code");
  });

  it("accepts Windows separators", () => {
    expect(pathTail("C:\\Users\\m4rocks\\Developer\\m4code", 2)).toBe("…/Developer/m4code");
  });
});
