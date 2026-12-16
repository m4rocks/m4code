import { describe, expect, it } from "vite-plus/test";

import type { UsageWindow } from "@/protocol/UsageWindow";

import { windowElapsedShare, windowPace, windowPaceMark } from "./usage.logic";

const MINUTE = 60_000;
const NOW = 1_700_000_000_000;

function makeWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    harness: "claude",
    id: "five_hour",
    label: "5-hour",
    usedPct: 50,
    resetsAt: NOW + 150 * MINUTE,
    windowDurationMins: 300,
    checkedAt: NOW - MINUTE,
    pace: { kind: "onPace" },
    ...overrides,
  };
}

describe("usage pacing logic", () => {
  it("computes elapsed share and pace mark in used and left modes", () => {
    // 1 hour elapsed of a 5-hour window (4 hours left) -> 20% elapsed, 80% left.
    const window = makeWindow({ resetsAt: NOW + 240 * MINUTE, windowDurationMins: 300 });
    expect(windowElapsedShare(window, NOW)).toBeCloseTo(0.2);
    expect(windowPaceMark(window, NOW, false)).toBeCloseTo(20);
    expect(windowPaceMark(window, NOW, true)).toBeCloseTo(80);
  });

  it("returns null mark and unknown pace when the window has no active clock", () => {
    for (const overrides of [
      { resetsAt: null },
      { resetsAt: 0 },
      { windowDurationMins: null },
      { windowDurationMins: 0 },
      // Already reset.
      { resetsAt: NOW },
      { resetsAt: NOW - MINUTE },
      // Reset is further away than the window duration.
      { resetsAt: NOW + 301 * MINUTE },
    ]) {
      const window = makeWindow(overrides);
      expect(windowElapsedShare(window, NOW)).toBeNull();
      expect(windowPaceMark(window, NOW, false)).toBeNull();
      expect(windowPace(window, NOW)).toEqual({ kind: "unknown" });
    }
  });

  it("classifies spending against elapsed time with a 5-point deadband", () => {
    // 75% elapsed (75 minutes left in a 300-minute window).
    const base = { resetsAt: NOW + 75 * MINUTE, windowDurationMins: 300 };
    expect(windowPace(makeWindow({ ...base, usedPct: 75 }), NOW)).toEqual({ kind: "onPace" });
    expect(windowPace(makeWindow({ ...base, usedPct: 80 }), NOW)).toEqual({ kind: "onPace" });
    expect(windowPace(makeWindow({ ...base, usedPct: 70 }), NOW)).toEqual({ kind: "onPace" });
    expect(windowPace(makeWindow({ ...base, usedPct: 90 }), NOW)).toEqual({ kind: "ahead", points: 15 });
    expect(windowPace(makeWindow({ ...base, usedPct: 60 }), NOW)).toEqual({ kind: "behind", points: 15 });
    expect(windowPace(makeWindow({ ...base, usedPct: null }), NOW)).toEqual({ kind: "unknown" });
  });
});
