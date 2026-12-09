import { describe, expect, it } from "vitest";

import { contextFraction, windowFraction } from "./usage.logic";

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
