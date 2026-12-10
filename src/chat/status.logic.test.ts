import { describe, expect, it } from "vitest";

import { formatDuration, noticeOwnsStatus, turnIsRunning, turnStatusLine } from "./status.logic";

/**
 * The status row: "Working… 42s  Esc to stop" while a turn runs, "Worked for 42s" after it, nothing otherwise. The
 * old app's `format_duration` is the number in both.
 */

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

describe("turnStatusLine", () => {
  it("counts up while a turn runs", () => {
    expect(
      turnStatusLine({ busy: true, startedAt: 1_000, now: 43_000, lastTurnMs: null }),
    ).toEqual({ kind: "working", label: "Working…", elapsed: "42s" });
  });

  it("keeps the label when the host did not say when the turn started", () => {
    expect(
      turnStatusLine({ busy: true, startedAt: null, now: 43_000, lastTurnMs: null }),
    ).toEqual({ kind: "working", label: "Working…", elapsed: null });
  });

  it("shows what the last turn cost once it has finished", () => {
    expect(
      turnStatusLine({ busy: false, startedAt: null, now: 90_000, lastTurnMs: 42_000 }),
    ).toEqual({ kind: "done", label: "Worked for 42s" });
  });

  it("draws nothing between turns it knows nothing about", () => {
    expect(
      turnStatusLine({ busy: false, startedAt: null, now: 1, lastTurnMs: null }),
    ).toBeNull();
  });

  it("prefers a notice that owns the status over the working line", () => {
    expect(
      turnStatusLine({
        busy: true,
        startedAt: 1_000,
        now: 43_000,
        lastTurnMs: null,
        noticeOwnsStatus: true,
      }),
    ).toBeNull();
  });

  it("hides the finished line while a notice owns the status too", () => {
    expect(
      turnStatusLine({
        busy: false,
        startedAt: null,
        now: 1,
        lastTurnMs: 42_000,
        noticeOwnsStatus: true,
      }),
    ).toBeNull();
  });
});

describe("noticeOwnsStatus", () => {
  it("counts only a notice that is still running", () => {
    expect(noticeOwnsStatus([{ active: true }])).toBe(true);
    expect(noticeOwnsStatus([{ active: false }, { active: false }])).toBe(false);
    expect(noticeOwnsStatus([])).toBe(false);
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
