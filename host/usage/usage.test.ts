import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";

import { failure } from "../base/errors.ts";
import { OneShot } from "../base/one-shot.ts";
import type { Pool } from "../harness/limits/pool.ts";
import type { AgentModel } from "../store/settings.ts";
import { closeTestHosts, testHost, type TestHostOptions } from "../test-host.ts";
import { modelWindows, paceOf } from "./windows.ts";

afterEach(closeTestHosts);

const MINUTE = 60_000;
const pool = (name: string, used: number, resetsInSeconds = 7200, seenAt = 0): Pool => ({
  name,
  usage: { five_hour: { utilization: used, resets_at: Math.floor(Date.now() / 1000) + resetsInSeconds, seen_at: seenAt }, seven_day: null },
});
const reads = (read: () => Effect.Effect<readonly Pool[], ReturnType<typeof failure>>, rest: { everyMs?: number; afterTurn?: boolean } = {}) => ({
  usage: { read, everyMs: rest.everyMs ?? null, afterTurn: rest.afterTurn ?? false },
});
const real = (adapters: TestHostOptions["adapters"], rest: TestHostOptions = {}) => testHost({ ...rest, adapters: adapters ?? {}, outside: { fakeAgent: false, ...rest.outside } });
const models = (...ids: string[]): AgentModel[] => ids.map((id) => ({ efforts: null, id, name: id }));

describe("a reading", () => {
  it("replaces only its own agent's windows, and an empty one replaces nothing", async () => {
    const { usage, host } = await testHost();
    expect(usage.store("claude", [pool("other", 0.5)])).toBe(true);
    expect(usage.store("codex", [pool("a", 0.5), pool("b", 0.5)])).toBe(true);
    expect(host.db.usageWindows().map((row) => row.id).toSorted()).toEqual(["a-five_hour", "b-five_hour", "five_hour"]);
    expect(usage.store("codex", [pool("a", 0.5)])).toBe(true);
    expect(usage.store("codex", [])).toBe(false);
    expect(host.db.usageWindows()).toHaveLength(2);
  });

  it("is taken again only after the agent's own interval, also when it said nothing", async () => {
    const nothing = () => Effect.succeed([]);
    const { usage, host } = await real({ codex: reads(nothing, { everyMs: 5 * MINUTE }), claude: reads(nothing) });
    const now = Date.now();
    expect(usage.due(now)).toEqual(["claude", "codex"]);
    host.db.setSetting("usage", "codex", now);
    host.db.setSetting("usage", "claude", now);
    expect(usage.due(now + 3 * MINUTE)).toEqual(["claude"]);
    host.db.saveUsageWindow("claude", "five_hour", "5-hour", 1, null, 300);
    expect(usage.due(now + MINUTE)).toEqual([]);
    expect(usage.due(now + 6 * MINUTE)).toEqual(["claude", "codex"]);
  });

  it("that fails or hangs costs no other agent its own, and one runs at a time", async () => {
    const [hangs, codex] = [new OneShot<readonly Pool[]>(), { asked: 0 }];
    const h = await real({
      claude: reads(() => Effect.map(hangs.wait, (pools) => pools ?? [])),
      codex: reads(() => Effect.suspend(() => (codex.asked++, Effect.succeed([pool("x", 0.25)])))),
      antigravity: reads(() => Effect.fail(failure("no log-in"))),
    });
    const all: Harness[] = ["claude", "codex", "antigravity"];
    const first = Effect.runPromise(h.usage.refresh(all));
    await expect.poll(() => h.host.db.usageWindows().length).toBe(1);
    await Effect.runPromise(h.usage.refresh(["claude"]));
    hangs.send([pool("y", 0.5)]);
    await first;
    expect(h.host.db.usageWindows().map((row) => `${row.harness} ${row.usedPct}`).toSorted()).toEqual(["claude 50", "codex 25"]);
    expect(codex.asked).toBe(1);
    expect(h.events.filter((event) => event.type === "usage")).toHaveLength(1);
  });

  it("an agent sent in the middle of its work is kept and told", async () => {
    const h = await testHost();
    h.usage.recordRateLimit("claude", "five_hour", 1.2, 100);
    h.usage.recordRateLimit("claude", "unknown_window", 0.5, 100);
    expect(h.events.filter((event) => event.type === "usage")).toMatchObject([{ windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: 100_000, windowDurationMins: 300 }] }]);
  });

  it("is not taken beside a test host's agent, not even when asked for", async () => {
    let asked = 0;
    const h = await testHost({ adapters: { claude: reads(() => Effect.sync(() => (asked++, []))) } });
    expect(await h.call(h.client(), "usage.windows", { force: true })).toEqual([]);
    h.usage.refreshAfterTurn("claude");
    expect(asked).toBe(0);
  });
});

describe("the windows of a model", () => {
  const row = (id: string, harness = "antigravity") => ({ harness, id, label: id, usedPct: 1, resetsAt: null, durationMins: null, checkedAt: 0 });
  const rows = [row("claude-and-gpt-models-five_hour"), row("gemini-models-five_hour"), row("gemini-4-models-five_hour"), row("five_hour"), row("five_hour", "codex")];
  const ids = (model: string | null) => modelWindows(rows, "antigravity", model).map((found) => found.id);

  it("are its most specific group's, and those all models share", () => {
    expect(ids("gemini-4-neon")).toEqual(["five_hour", "gemini-4-models-five_hour"]);
    expect(ids("Gemini Helium")).toEqual(["five_hour", "gemini-models-five_hour"]);
    expect(ids("gpt-6")).toEqual(["five_hour", "claude-and-gpt-models-five_hour"]);
    expect(ids("gptx")).toEqual(["five_hour"]);
    expect(ids(null)).toEqual(["five_hour"]);
  });

  it("have a pace once their time is known", () => {
    const now = 1_000 * MINUTE;
    const pace = (usedPct: number | null) => paceOf({ usedPct, resetsAt: now + 75 * MINUTE, durationMins: 300 }, now);
    expect([pace(75), pace(90), pace(60), pace(null)]).toEqual([{ kind: "onPace" }, { kind: "ahead", points: 15 }, { kind: "behind", points: 15 }, { kind: "unknown" }]);
  });
});

describe("what other agents have left", () => {
  it("is judged by model group, and never from an old or expired reading", async () => {
    const h = await testHost({
      adapters: { antigravity: reads(() => Effect.succeed([])), codex: reads(() => Effect.succeed([])) },
      extensions: {
        subagents: {
          silence: () => undefined, targets: () => ["antigravity", "codex", "opencode"], notifyBlocked: () => undefined, isStaleNotice: () => false,
          gatherReports: (message, queue) => ({ message, queue, taken: [] }), beginLive: () => true, notLive: () => true, readLive: () => undefined, isReport: () => false,
        },
      },
    });
    const { host, usage } = h;
    host.settings.edit((settings) => {
      settings.custom_subagents.antigravity_catalog = models("gemini-4-neon", "claude-sonnet-5-5");
      settings.custom_subagents.codex_catalog = models("gpt-6");
      settings.custom_subagents.opencode_catalog = models("any");
    });
    await Effect.runPromise(host.harnesses.list);
    const now = Date.now();
    const seconds = Math.floor(now / 1000);
    usage.store("antigravity", [pool("Gemini Models", 0.12, 7200, seconds), pool("Claude and GPT models", 0.91, 7200, seconds)]);
    // Read from an old log: stored just now, but seen two hours ago.
    usage.store("codex", [pool("Codex", 0.15, 14_400, seconds - 7200)]);
    host.db.saveUsageWindow("claude", "five_hour", "5-hour", 88, now - MINUTE, 300);
    expect(usage.limits("antigravity", "gemini-4-neon").five_hour?.utilization).toBeCloseTo(0.12);
    expect(usage.limits("antigravity", "gpt-6").five_hour?.utilization).toBeCloseTo(0.91);
    expect(usage.peers("claude", now)).toMatchObject([
      { harnessKey: "codex", summary: "no recent usage reading", hasHeadroom: false, knownUsage: false },
      { harnessKey: "opencode", summary: "usage not tracked", hasHeadroom: true, knownUsage: false },
      { harnessKey: "antigravity", hasHeadroom: true, knownUsage: true },
    ]);
    expect(usage.overview(now)).toMatch(/^Usage & pace:\n- Antigravity \(antigravity\): Claude and GPT models 5-hour: 91% used .*; Gemini Models 5-hour: 12% used[^\n]*$/);
    host.db.saveUsageWindow("codex", "five_hour", "5-hour", 12, now + 240 * MINUTE, 300);
    expect(usage.overview(now)).toContain("- Codex (codex): 5-hour: 12% used");
  });
});

it("a refused rate limit is stored as a fully used window, with its reset in milliseconds", async () => {
  const { usage, host } = await testHost();
  usage.recordRateLimit("claude", "five_hour", 1, 4_000_000_000);
  expect(host.db.usageWindows()).toMatchObject([{ harness: "claude", id: "five_hour", usedPct: 100, resetsAt: 4_000_000_000_000 }]);
});
