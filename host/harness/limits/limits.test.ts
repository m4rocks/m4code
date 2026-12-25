import { describe, expect, it } from "vite-plus/test";

import type { UsageLimits } from "../../store/limits.ts";
import { usageLimitMessage } from "./message.ts";
import { computePace, formatResetIn, formatWindowSummary, PACE_FRESH_MAX_AGE_MS, PaceTracker, type PeerUsage } from "./pace.ts";
import { RunwayTracker } from "./runway.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

describe("a usage limit in words", () => {
  const ollama = 'Provider request failed with HTTP 429: {"error":{"code":"GoUsageLimitError"}}';
  it.each([
    ["You’ve hit your usage limit. Upgrade to Pro.", "You’ve hit your usage limit. Upgrade to Pro."],
    ["You've hit your usage limit.", "You've hit your usage limit."],
    ["rate_limit_error: 429", "rate_limit_error: 429"],
    ["Internal error: You've hit your 5-hour limit · resets 7:10pm (Europe/Bucharest)", "You've hit your 5-hour limit · resets 7:10pm (Europe/Bucharest)"],
    ["⚠ Individual quota reached. Please upgrade. Resets in 56m9s.", "Individual quota reached. Please upgrade. Resets in 56m9s."],
    ["Claude AI usage limit reached|1794999616", "Claude AI usage limit reached|1794999616"],
    ["5-hour usage limit reached", "5-hour usage limit reached"],
    ["5-hour third-party usage limit reached", "5-hour third-party usage limit reached"],
    ["Quota limit reached", "Quota limit reached"],
    [`Internal error: ${ollama}`, ollama],
    ["Provider request failed with HTTP 429", "Provider request failed with HTTP 429"],
    ["Error running remote compact task: You’ve hit your usage limit. Try again at 7:25 PM.", "You’ve hit your usage limit. Try again at 7:25 PM."],
    ['429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}', '429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}'],
    ["You're out of Vibe allowance.", "You're out of Vibe allowance."],
    ["You're out of Vibe allowance. It resets on January 1, 2027.", "You're out of Vibe allowance. It resets on January 1, 2027."],
    ["Rate limit exceeded for mistral (model: devstral).", "Rate limit exceeded for mistral (model: devstral)."],
  ])("knows %j", (text, message) => expect(usageLimitMessage(text)).toBe(message));

  it.each([
    "Build succeeded.",
    "429 tests passed.",
    "Internal error: connection reset",
    "Fixed the quota exceeded check and tests pass.",
    "All tests pass, including the usage limit reached case.",
    "To handle HTTP errors, retry when the API returns `rate limit exceeded` with backoff.",
    `You've hit your usage limit. ${"x".repeat(300)}`,
    "",
  ])("does not take %j for one", (text) => expect(usageLimitMessage(text)).toBeNull());
});

describe("pace", () => {
  it("compares what is used with the time that passed", () => {
    const pace = (used: number) => computePace(used, 240 * MIN, 300, 0)?.pace;
    expect([pace(25), pace(26), pace(14)]).toEqual([{ kind: "onPace" }, { kind: "ahead", points: 6 }, { kind: "behind", points: 6 }]);
  });

  it("says nothing without a reading, after a reset, or for another window", () => {
    expect([computePace(null, HOUR, 60, 0), computePace(5, null, 60, 0), computePace(5, HOUR, 0, 0)]).toEqual([null, null, null]);
    expect([computePace(5, HOUR, 60, HOUR), computePace(5, 3 * HOUR, 60, 0)]).toEqual([null, null]);
  });

  it("counts down in at most two units", () => {
    const left = [0, 30_000, 45 * MIN, HOUR, 3 * HOUR + 54 * MIN, 47 * HOUR, 48 * HOUR, 52 * HOUR].map((ms) => formatResetIn(ms, 0));
    expect(left).toEqual([null, "1m", "45m", "1h", "3h 54m", "47h", "2d", "2d 4h"]);
  });

  it("sums a window up", () => {
    expect(formatWindowSummary("5-hour", 35, 240 * MIN, 300, 0)).toBe("5-hour: 35% used (20% elapsed, +15 pts ahead, resets in 4h)");
    expect(formatWindowSummary("5-hour", 10, 240 * MIN, 300, 0)).toBe("5-hour: 10% used (20% elapsed, 10 pts behind, resets in 4h)");
    expect(formatWindowSummary("7-day", 120, null, null, 0)).toBe("7-day: 100% used");
  });
});

describe("the pace warning", () => {
  const now = 1_000 * MIN;
  const resetsAt = now + 240 * MIN;
  const window = (usedPct: number, reset = resetsAt, checkedAt = now, id = "five_hour", label = "5-hour") => ({ id, label, usedPct, resetsAt: reset, durationMins: 300, checkedAt });
  const peer = (hasHeadroom: boolean, knownUsage = true, harnessName = "Codex"): PeerUsage => ({ harnessKey: harnessName.toLowerCase(), harnessName, summary: "5-hour: 10% used", hasHeadroom, knownUsage });
  const watch = () => {
    const tracker = new PaceTracker();
    return (windows: ReturnType<typeof window>[], peers: PeerUsage[] = [peer(true)], at = now) => {
      const nudge = tracker.evaluate("Claude Code", windows, peers, at);
      if (nudge !== null) tracker.commit(nudge);
      return nudge;
    };
  };

  it("stays quiet early on, close to pace, on old readings and from 90%", () => {
    const observe = watch();
    expect(observe([window(18, now + 295 * MIN)])).toBeNull();
    expect(observe([window(29)])).toBeNull();
    expect(observe([window(40, resetsAt, now - PACE_FRESH_MAX_AGE_MS)])).toBeNull();
    expect(observe([window(92)])).toBeNull();
  });

  it("warns early, escalates once, and starts over with a new window", () => {
    const observe = watch();
    const early = observe([window(35)]);
    expect(early).toMatchObject({ escalated: false, percentUsed: 35, aheadPoints: 15 });
    expect(early?.notice).toBe("Usage pacing is ahead (+15 pts on 5-hour, 35% used) — told the agent.");
    expect(early?.message).toMatch(/^\[m4code usage notice\] Your Claude Code subscription is spending ahead of pace — 5-hour: 35% used \(20% elapsed, \+15 pts ahead, resets in 4h\)\.\n\n/);
    expect(early?.message).toContain("- Codex (`codex`) [headroom]: 5-hour: 10% used");
    expect(early?.message).toContain("spawn_subagent");
    // The same level is not repeated, also when the reset time wobbles.
    expect(observe([window(38, resetsAt + 2_000)])).toBeNull();
    const high = observe([window(48)], [peer(false)]);
    expect(high?.notice).toBe("Usage pacing is running high (+28 pts on 5-hour, 48% used) — reminded the agent.");
    expect(high?.message).toContain("Codex (`codex`) [low/ahead]:");
    expect(high?.message).not.toContain("spawn_subagent");
    expect(observe([window(65)])).toBeNull();
    const next = resetsAt + 60 * MIN;
    expect(observe([window(35, resetsAt + 300 * MIN, next)], [], next)).toMatchObject({ escalated: false });
  });

  it("does not count as told until it was delivered", () => {
    const tracker = new PaceTracker();
    expect(tracker.evaluate("Codex", [window(35)], [], now)).not.toBeNull();
    expect(tracker.evaluate("Codex", [window(35)], [], now)).not.toBeNull();
  });

  it("gives one warning for two windows, about the worse one", () => {
    const observe = watch();
    const both = [window(35), window(60, resetsAt, now, "seven_day", "7-day")];
    expect(observe(both)).toMatchObject({ windowLabel: "7-day", escalated: true });
    expect(observe(both)).toBeNull();
  });

  it("lists the harnesses with room first", () => {
    const message = watch()([window(35)], [peer(false, false, "A"), peer(false, true, "B"), peer(true, false, "C"), peer(true, true, "D")])?.message ?? "";
    expect(message.match(/^- (?:A|B|C|D) .*?\[.*?\]/gm)).toEqual(["- D (`d`) [headroom]", "- C (`c`) [available]", "- B (`b`) [low/ahead]", "- A (`a`) [usage unknown]"]);
  });
});

describe("the runway warning", () => {
  const at = (utilization: number | null, resets_at: number | null): UsageLimits => ({ five_hour: { utilization, resets_at, seen_at: 100 }, seven_day: null });

  it("estimates what is left and says it once per window", () => {
    const tracker = new RunwayTracker();
    expect(tracker.observe(at(0.8, 5 * HOUR), 100_000, true, HOUR)).toBeNull();
    const nudge = tracker.observe(at(0.92, 5 * HOUR), 460_000, true, 2 * HOUR);
    expect(nudge).toMatchObject({ windowLabel: "5-hour", percentUsed: 92, remaining: [200_000, 300_000] });
    expect(nudge?.message).toBe(
      "[m4code usage notice] You are approaching your 5-hour usage limit (92% used; at your current rate you will hit the limit in roughly 200k–300k tokens). Auto-handoff will happen then, so wrap up your current step cleanly without leaving anything half-finished—you don't need to interrupt or switch models yourself.",
    );
    expect(tracker.observe(at(0.95, 5 * HOUR), 550_000, true, 3 * HOUR)).toBeNull();
    expect(tracker.observe(at(0.91, 10 * HOUR), 600_000, false, 6 * HOUR)?.message).toContain("Wrap up your current step cleanly so nothing");
  });

  it("does not take a wobbling or missing reset time for a new window", () => {
    const tracker = new RunwayTracker();
    const reset = 1_795_743_798_000;
    const now = 1_795_000_000_000;
    const fires = (used: number, resets: number | null, when = now) => tracker.observe(at(used, resets), 150_000, true, when) !== null;
    expect([fires(0.89, reset), fires(0.9, reset - 1_000), fires(0.9, reset), fires(0.91, reset - 1_000), fires(0.92, null), fires(0.92, reset + 4_000)]).toEqual([false, true, false, false, false, false]);
    expect(fires(0.91, reset + 7 * 86_400_000, reset + 1)).toBe(true);
  });

  it("reads 90% as stored by a 32-bit float, and leaves a used-up window alone", () => {
    expect(new RunwayTracker().observe(at(Math.fround(0.9), HOUR), 0, false, 0)).toMatchObject({ percentUsed: 90, remaining: null });
    expect(new RunwayTracker().observe(at(1, HOUR), 0, false, 0)).toBeNull();
    expect(new RunwayTracker().observe(at(0.95, HOUR), 0, false, HOUR)).toBeNull();
  });
});
