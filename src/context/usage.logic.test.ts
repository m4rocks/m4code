import { describe, expect, it } from "vite-plus/test";

import type { UsageWindow } from "@/protocol/UsageWindow";

import { agentRoom, roomLabel, shownUsageWindows, tightestRoom, usagePools, windowElapsedShare, windowPace, windowPaceMark } from "./usage.logic";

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

describe("what an agent has left", () => {
  const at = (time: number) => `t+${(time - NOW) / MINUTE}`;
  const window = (id: string, usedPct: number, over: Partial<UsageWindow> = {}) => makeWindow({ id, usedPct, ...over });

  it("is its tightest window, and skips one that has already reset", () => {
    const windows = [window("five_hour", 20), window("seven_day", 70, { resetsAt: NOW + 600 * MINUTE }), window("five_hour", 99, { harness: "codex" })];
    expect(agentRoom(windows, "claude", NOW)).toMatchObject({ used: 70, resetsAt: NOW + 600 * MINUTE });
    expect(agentRoom([window("five_hour", 100, { resetsAt: NOW - 1 }), window("seven_day", 30)], "claude", NOW)?.used).toBe(30);
    expect(agentRoom(windows, "vibe", NOW)).toBeNull();
  });

  it("takes the model group with the most room", () => {
    const windows = [window("claude-models-five_hour", 100), window("gemini-models-five_hour", 10), window("gemini-models-seven_day", 40)];
    expect(agentRoom(windows, "claude", NOW)?.used).toBe(40);
  });

  it("warns from the tightest model group, not the one with the most room", () => {
    const windows = [
      window("claude-and-gpt-models-five_hour", 0),
      window("claude-and-gpt-models-seven_day", 10),
      window("gemini-models-five_hour", 99),
      window("gemini-models-seven_day", 26),
      window("old-models-five_hour", 100, { resetsAt: NOW - 1 }),
    ].map((found) => ({ ...found, harness: "antigravity" as const }));
    expect(agentRoom(windows, "antigravity", NOW)?.used).toBe(10);
    expect(tightestRoom(windows, "antigravity", NOW)).toMatchObject({ used: 99, window: { id: "gemini-models-five_hour" } });
    expect(tightestRoom(windows, "vibe", NOW)).toBeNull();
  });

  it("leaves a group's limits to the models it names", () => {
    const windows = [window("opencode-go/five_hour", 20), window("opencode-go/subscription_month", 100)].map((found) => ({ ...found, harness: "opencode" as const }));
    expect(agentRoom(windows, "opencode", NOW)?.used).toBe(100);
    expect(agentRoom(windows, "opencode", NOW, "opencode-go/kimi")?.used).toBe(100);
    expect(agentRoom(windows, "opencode", NOW, "opencode/big-pickle")).toBeNull();
    expect(agentRoom([window("claude-models-five_hour", 100)], "claude", NOW, "opus")?.used).toBe(100);
  });

  it("reads as the meters are set to", () => {
    expect(roomLabel({ used: 38, resetsAt: null }, false, at)).toBe("38% used");
    expect(roomLabel({ used: 38, resetsAt: null }, true, at)).toBe("62% left");
    expect(roomLabel({ used: 100, resetsAt: NOW + 5 * MINUTE }, true, at)).toBe("At limit until t+5");
    expect(roomLabel({ used: 100, resetsAt: null }, false, at)).toBe("At limit");
  });
});

describe("shown usage windows", () => {
  it("names each model group so the settings list can offer every adapter's groups", () => {
    const windows = [
      makeWindow({ harness: "claude" }),
      makeWindow({ harness: "opencode", id: "opencode-go/five_hour", label: "OpenCode Go 5-hour" }),
      makeWindow({ harness: "antigravity", id: "gemini-models-five_hour", label: "Gemini Models 5-hour" }),
    ];
    expect(usagePools(windows).map((pool) => [pool.key, pool.name])).toEqual([
      ["claude", null],
      ["opencode-go", "OpenCode Go"],
      ["gemini-models", "Gemini Models"],
    ]);
  });

  it("keeps every group by default, and only the chosen group once one is picked", () => {
    const windows = [
      makeWindow({ harness: "antigravity", id: "claude-and-gpt-models-five_hour", label: "Claude and GPT models 5-hour", usedPct: 100 }),
      makeWindow({ harness: "antigravity", id: "gemini-models-five_hour", label: "Gemini Models 5-hour", usedPct: 20 }),
      makeWindow({ harness: "opencode", id: "opencode-go/five_hour", label: "OpenCode Go 5-hour", usedPct: 30 }),
      makeWindow({ harness: "claude", usedPct: 40 }),
    ];
    expect(shownUsageWindows(windows, null)).toEqual(windows);
    expect(
      shownUsageWindows(windows, { usage_groups: { antigravity: "gemini-models", opencode: "opencode-go", claude: "claude" } }),
    ).toEqual([windows[1], windows[2], windows[3]]);
    // A group that is no longer reported does not hide every reading.
    expect(shownUsageWindows(windows, { usage_groups: { antigravity: "retired-models" } })).toEqual(windows);
  });
});
