import { describe, expect, it } from "vitest";

import type { Pace } from "@/protocol/Pace";
import type { SpendDay } from "@/protocol/SpendDay";

import {
  contextFraction,
  paceReading,
  sparkline,
  spendMetric,
  spendSeries,
  spendValues,
  windowFraction,
  windowTone,
} from "./usage.logic";

function day(overrides: Partial<SpendDay> = {}): SpendDay {
  return {
    day: "2025-11-03",
    harness: "claude",
    inputTokens: 1000,
    outputTokens: 200,
    cachedTokens: 50,
    costUsd: 0.5,
    ...overrides,
  };
}

describe("paceReading", () => {
  it("has nothing to say without a pace", () => {
    expect(paceReading({ kind: "unknown" })).toBeNull();
  });

  it("calls the deadband on pace", () => {
    expect(paceReading({ kind: "onPace" })).toEqual({ text: "on pace", tone: "muted" });
  });

  it("warns when the window will run out before it reopens", () => {
    expect(paceReading({ kind: "ahead", points: 12 })).toEqual({ text: "12 pts ahead", tone: "warning" });
  });

  it("stays calm when spending is behind", () => {
    expect(paceReading({ kind: "behind", points: 4 })).toEqual({ text: "4 pts behind", tone: "success" });
  });
});

describe("windowFraction", () => {
  it("is the used share of the window", () => {
    expect(windowFraction(42)).toBeCloseTo(0.42);
    expect(windowFraction(0)).toBe(0);
    expect(windowFraction(100)).toBe(1);
  });

  it("clamps and treats a missing value as empty", () => {
    expect(windowFraction(130)).toBe(1);
    expect(windowFraction(-5)).toBe(0);
    expect(windowFraction(null)).toBe(0);
  });
});

describe("windowTone", () => {
  it("turns to the warning color near the limit", () => {
    expect(windowTone(89)).toBe("primary");
    expect(windowTone(90)).toBe("warning");
    expect(windowTone(null)).toBe("primary");
  });
});

describe("contextFraction", () => {
  it("is the used share of the context", () => {
    expect(contextFraction({ used: 50_000, size: 200_000 })).toBeCloseTo(0.25);
    expect(contextFraction({ used: 400_000, size: 200_000 })).toBe(1);
  });

  it("is null without a reported size", () => {
    expect(contextFraction(null)).toBeNull();
    expect(contextFraction({ used: 0, size: 0 })).toBeNull();
  });
});

describe("spendSeries", () => {
  it("adds the harnesses of a day together", () => {
    const points = spendSeries([
      day({ harness: "claude", costUsd: 0.5 }),
      day({ harness: "codex", costUsd: 0.25, inputTokens: 500, outputTokens: 0, cachedTokens: 0 }),
    ]);
    expect(points).toEqual([{ day: "2025-11-03", costUsd: 0.75, tokens: 1750 }]);
  });

  it("sorts days oldest first", () => {
    const points = spendSeries([day({ day: "2025-11-03" }), day({ day: "2025-11-01" })]);
    expect(points.map((point) => point.day)).toEqual(["2025-11-01", "2025-11-03"]);
  });

  it("leaves a day unpriced when no harness had a price", () => {
    const points = spendSeries([day({ costUsd: null })]);
    expect(points[0]?.costUsd).toBeNull();
  });

  it("keeps the price of the harness that had one", () => {
    const points = spendSeries([day({ harness: "claude", costUsd: null }), day({ harness: "codex", costUsd: 1 })]);
    expect(points[0]?.costUsd).toBe(1);
  });
});

describe("spendMetric", () => {
  it("charts dollars when the host priced the spend", () => {
    expect(spendMetric([{ day: "a", costUsd: 0.4, tokens: 10 }])).toBe("cost");
  });

  it("falls back to tokens", () => {
    expect(spendMetric([{ day: "a", costUsd: null, tokens: 10 }])).toBe("tokens");
    expect(spendMetric([])).toBe("tokens");
  });

  it("reads the chosen value from each point", () => {
    const points = spendSeries([day()]);
    expect(spendValues(points, "cost")).toEqual([0.5]);
    expect(spendValues(points, "tokens")).toEqual([1250]);
  });
});

describe("sparkline", () => {
  it("has no shape without points", () => {
    expect(sparkline([], 100, 20)).toEqual({ line: "", area: "", max: 0 });
    expect(sparkline([1], 0, 20).line).toBe("");
  });

  it("puts the largest value at the top and the smallest on the baseline", () => {
    const shape = sparkline([0, 10], 100, 20);
    expect(shape.max).toBe(10);
    expect(shape.line).toBe("M0,20 L100,0");
    expect(shape.area).toBe("M0,20 L100,0 L100,20 L0,20 Z");
  });

  it("centers a single point", () => {
    const shape = sparkline([5], 100, 20);
    expect(shape.line).toBe("M50,0");
    expect(shape.area).toBe("M50,0 L50,20 L50,20 Z");
  });

  it("keeps flat data on the baseline instead of dividing by zero", () => {
    expect(sparkline([0, 0], 100, 20).line).toBe("M0,20 L100,20");
  });

  it("spaces three points evenly", () => {
    expect(sparkline([0, 1, 0], 100, 20).line).toBe("M0,20 L50,0 L100,20");
  });
});

interface PaceFixture {
  pace: Pace;
  expected: string | null;
}

describe("paceReading over every kind", () => {
  const fixtures: PaceFixture[] = [
    { pace: { kind: "unknown" }, expected: null },
    { pace: { kind: "onPace" }, expected: "on pace" },
    { pace: { kind: "ahead", points: 1 }, expected: "1 pt ahead" },
    { pace: { kind: "behind", points: 1 }, expected: "1 pt behind" },
  ];

  for (const fixture of fixtures) {
    it(`reads ${fixture.pace.kind}`, () => {
      expect(paceReading(fixture.pace)?.text ?? null).toBe(fixture.expected);
    });
  }
});
