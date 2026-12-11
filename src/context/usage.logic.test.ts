import { describe, expect, it } from "vite-plus/test";

import type { UsageWindow } from "@/protocol/UsageWindow";

import { contextFraction, usagePools, windowFraction } from "./usage.logic";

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

describe("usagePools", () => {
  const window = (id: string, label: string): UsageWindow => ({
    harness: "antigravity",
    id,
    label,
    usedPct: 10,
    resetsAt: null,
    windowDurationMins: null,
    checkedAt: 0,
    pace: { kind: "unknown" },
  });

  it("puts a harness's single reading on one row", () => {
    const pools = usagePools([window("five_hour", "5-hour"), window("seven_day", "7-day")]);
    expect(pools).toHaveLength(1);
    expect(pools[0].name).toBeNull();
    expect(pools[0].five?.id).toBe("five_hour");
    expect(pools[0].seven?.id).toBe("seven_day");
  });

  it("gives each model group of a split reading its own row", () => {
    const pools = usagePools([
      window("gemini-models-five_hour", "Gemini Models 5-hour"),
      window("gemini-models-seven_day", "Gemini Models 7-day"),
      window("claude-and-gpt-models-five_hour", "Claude and GPT models 5-hour"),
      window("claude-and-gpt-models-seven_day", "Claude and GPT models 7-day"),
    ]);
    expect(pools.map((pool) => pool.name)).toEqual(["Gemini Models", "Claude and GPT models"]);
    expect(pools[1].five?.id).toBe("claude-and-gpt-models-five_hour");
    expect(pools[1].seven?.id).toBe("claude-and-gpt-models-seven_day");
  });
});
