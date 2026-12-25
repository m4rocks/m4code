import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";

import { v7 } from "../base/uuid.ts";
import { closeTestHosts, testHost, type TestHost } from "../test-host.ts";
import { effortFor, fitted } from "./advice.ts";
import { SYNC_ROWS } from "./observations.ts";

afterEach(closeTestHosts);

const HOUR = 3_600_000;
const row = (rest: object = {}) => ({ id: v7(), at: 1, updated: 1, role: "Manual", model: "m", harness: "claude", effort: "", reason: "", kind: "turn", failed: false, ...rest });

/** A host whose agents offer these models. */
async function withModels(models: Partial<Record<Harness, string[]>>, client: object = {}): Promise<TestHost> {
  const h = await testHost();
  h.host.db.setSetting("environment", "client", client);
  h.host.settings.edit((settings) => {
    settings.enabled_harnesses = Object.keys(models) as Harness[];
    for (const [harness, ids] of Object.entries(models)) {
      const listed = ids.map((id) => ({ efforts: null, id, name: id }));
      if (harness === "claude") settings.claude_models = listed;
      else settings.custom_subagents[`${harness as Exclude<Harness, "claude">}_catalog`] = listed;
    }
  });
  return h;
}
const reading = (h: TestHost, harness: Harness, used: number, resetIn: number) =>
  h.host.db.saveUsageWindow(harness, "five_hour", "5-hour", used, Date.now() + resetIn, 300);

describe("an effort", () => {
  const some: Effort[] = ["low", "high", "max"];

  it("the model lacks moves to the closest it has", () => {
    const cases: [Effort[], string | null, string | null][] = [
      [some, "medium", "high"], [some, "xhigh", "high"], [some, "low", "low"], [[], "medium", "medium"], [["max"], "medium", "max"], [some, null, null], [some, "minimal", "minimal"], [["low", "max"], "high", "low"],
    ];
    for (const [levels, wanted, fits] of cases) expect([levels, wanted, fitted(levels, wanted)]).toEqual([levels, wanted, fits]);
  });

  it("of a worker is the lowest for quick work, else the usual one, and never max", () => {
    const all: Effort[] = ["low", "medium", "high", "xhigh", "max"];
    expect([effortFor("light", all, null), effortFor("light", ["high", "max"], null), effortFor("light", ["max"], null), effortFor("light", [], null)]).toEqual(["low", "high", null, null]);
    expect([effortFor("normal", all, "medium"), effortFor("normal", ["low"], "medium"), effortFor("normal", all, null)]).toEqual(["medium", null, null]);
  });
});

describe("a suggestion", () => {
  it("needs a clear reason and another agent with room", async () => {
    const h = await withModels({ claude: ["opus"], codex: ["gpt", "gpt-pro"] }, { favoriteModels: ["codex:gpt-pro"] });
    const { id } = h.add({ model: "opus" });
    const nudge = (threadId: string | null = id, harness: string | null = null) => h.advice.nudge(threadId, harness);
    reading(h, "claude", 50, 3 * HOUR);
    reading(h, "codex", 40, 3 * HOUR);
    expect(nudge()).toBeNull();
    reading(h, "claude", 90, 2 * HOUR);
    expect(nudge()).toMatchObject({ kind: "limit", harness: "codex", model: "gpt-pro" });
    h.host.db.setStatus(id, "working", null, false);
    expect(nudge()).toBeNull();
    h.host.db.setStatus(id, "idle", null, false);
    expect(h.advice.nudge(h.add({ model: "opus", parentId: id }).id, null)).toBeNull();
    reading(h, "claude", 68, 2 * HOUR);
    expect(nudge()).toBeNull();
    // A new session hears about a window that resets soon with most of it unused.
    reading(h, "codex", 30, HOUR / 2);
    expect(nudge(null, "claude")).toMatchObject({ kind: "unused" });
    h.host.db.setSetting("environment", "client", { intelligence: { suggestions: false } });
    expect(nudge(null, "claude")).toBeNull();
  });

  it("names the window that is tight for each agent", async () => {
    const h = await withModels({ claude: ["opus"], codex: ["gpt"] });
    reading(h, "codex", 95, HOUR);
    reading(h, "claude", 10, HOUR);
    h.host.db.saveUsageWindow("claude", "seven_day", "7-day", 70, Date.now() + 24 * HOUR, 10_080);
    const { text } = h.advice.nudge(h.add({ harness: "codex", model: "gpt" }).id, null) ?? { text: "" };
    expect(text).toContain("5% of its 5-hour limit left");
    expect(text).toContain("Claude Code has 30% of its 7-day limit left");
  });

  it("a rewritten conversation is not an expired cache", async () => {
    const h = await withModels({ claude: ["opus"], codex: ["gpt"] });
    const kind = (id: string) => h.advice.nudge(id, null)?.kind ?? null;
    reading(h, "claude", 40, HOUR);
    reading(h, "codex", 68, HOUR);
    // Codex keeps its cache for 30 minutes, so a closed session is judged by the time since its last turn.
    const closed = h.add({ harness: "codex", model: "gpt" });
    h.observations.record(closed, { threadId: closed.id, from: 0, startedAt: Date.now(), result: null, kind: "compact" });
    expect(h.host.db.threadMeta(closed.id)["cacheBust"]).toBe("compaction");
    for (const why of ["settings", "handoff", "rewind"]) {
      h.advice.bust(closed.id, why);
      expect([why, kind(closed.id)]).toEqual([why, null]);
    }
    h.host.db.updateThreadMeta(closed.id, (meta) => void (meta["lastTurnEnd"] = Date.now() - 31 * 60_000));
    expect(kind(closed.id)).toBe("cache");
    // A running session's own deadline decides.
    reading(h, "claude", 79, HOUR);
    reading(h, "codex", 23, HOUR);
    const live = h.add({ model: "opus" });
    expect(kind(live.id)).toBeNull();
    h.host.live.setState(live.id, { ...h.host.live.state(live.id), cacheExpired: true });
    expect(kind(live.id)).toBe("cache");
  });
});

describe("the advisor", () => {
  it("chosen for a session beats the setting, and null clears it", async () => {
    const h = await testHost();
    const { id } = h.add();
    const pick = (model: unknown) => h.call(h.client(), "intelligence.advisor", { id, model });
    expect(h.advice.preferredAdvisor(id)).toBeNull();
    h.host.settings.set([["advisor_model", { harness: "codex", id: "gpt-pro" }]], false);
    expect(h.advice.preferredAdvisor(id)).toBe("codex:gpt-pro");
    expect(await pick({ harness: "claude", id: "opus" })).toBe(true);
    expect(h.advice.preferredAdvisor(id)).toBe("claude:opus");
    expect(await h.call(h.client(["read"]), "intelligence.session", { id })).toEqual({ advisor: { harness: "claude", id: "opus" } });
    await pick(null);
    expect(h.advice.preferredAdvisor(id)).toBe("codex:gpt-pro");
    expect(await pick({ harness: "nope", id: "x" })).toMatchObject({ code: "bad_request" });
  });

  it("takes only the advisor role, and refuses the retired review role without changing the choice", async () => {
    const h = await testHost();
    const { id } = h.add();
    const pick = (role: unknown) =>
      h.call(h.client(), "intelligence.advisor", { id, role, model: { harness: "claude", id: "opus" } });
    expect(await pick("advisor")).toBe(true);
    expect(h.advice.preferredAdvisor(id)).toBe("claude:opus");
    for (const role of ["review", null, 1]) {
      expect(await pick(role)).toMatchObject({ code: "bad_request" });
      expect(h.advice.preferredAdvisor(id)).toBe("claude:opus");
    }
    expect(await h.call(h.client(), "intelligence.advisor", { id, role: "review", model: null })).toMatchObject({ code: "bad_request" });
    expect(h.host.db.threadMeta(id)["advisorModel"]).toEqual({ harness: "claude", id: "opus" });
  });
});

describe("observations", () => {
  it("hold known fields only, and the newest copy wins", async () => {
    const { observations } = await testHost();
    const first = row({ role: "<script>alert(1)</script>" });
    expect(observations.add([first])).toBe(true);
    expect(observations.add([first])).toBe(false);
    expect(observations.add([{ ...first, feedback: "Helpful" }])).toBe(false);
    expect(observations.add([{ ...first, updated: 2, feedback: "Too shallow" }])).toBe(true);
    expect(observations.latest(10)).toMatchObject([{ feedback: "Too shallow" }]);
    for (const bad of [{ secret: "x" }, { feedback: "Great" }, { id: "not-a-uuid" }, { quota: 140 }, { input: -1 }, { updated: 0 }, { updated: Date.now() + HOUR }, { model: undefined }]) {
      expect([bad, observations.add([row(), { ...first, ...bad }])]).toMatchObject([bad, { code: "bad_request" }]);
    }
    expect(observations.latest(10)).toHaveLength(1);
  });

  it("from a linked desktop skip a bad row, and a batch fits one request", async () => {
    const { observations } = await testHost();
    const full = (at: number) => row({ at, updated: at, model: "claude-opus-5-5", effort: "high", entry: 12, input: 123_456, output: 4_567, cached: 100_000, written: 2_000, durationMs: 54_321, context: 150_000, gap: 1_800_000, bust: false, forecast: 1.25, quota: 1.5, feedback: "Helpful" });
    expect(observations.addFromPeer([full(1), { ...full(5), updated: "soon" }, full(2)])).toBe(true);
    expect(observations.latest(10)).toHaveLength(2);
    observations.add(Array.from({ length: SYNC_ROWS + 50 }, (_, at) => full(at + 3)));
    const batch = observations.changed(SYNC_ROWS);
    expect(batch).toHaveLength(SYNC_ROWS);
    expect(JSON.stringify(batch).length).toBeLessThan(1_500_000);
  });

  it("measure a turn, what broke its cache, and forget what a rewind undid", async () => {
    const h = await testHost();
    const thread = h.add({ model: "m" });
    const usage = { inputTokens: 100, outputTokens: 5, cachedReadTokens: 60 };
    const turn = (from: number) => h.observations.record(thread, { threadId: thread.id, from, startedAt: Date.now(), result: { stopReason: "end_turn", usage }, kind: "turn" });
    turn(1);
    h.advice.bust(thread.id, "settings");
    turn(5);
    const rows = h.observations.latest(10).toSorted((a, b) => Number(a["entry"]) - Number(b["entry"]));
    expect(rows).toMatchObject([{ entry: 1, failed: false, input: 100, cached: 60 }, { entry: 5, bust: true, gap: expect.any(Number) }]);
    expect(rows[0]).not.toHaveProperty("gap");
    h.observations.rewound(thread.id, 3);
    expect(h.observations.latest(10).filter((seen) => seen["rewound"] === true)).toMatchObject([{ entry: 5 }]);
    expect(h.host.db.threadMeta(thread.id)).toMatchObject({ cacheBust: "rewind", observations: { 1: expect.any(String) }, recent: { length: 2 } });
    expect(Object.keys(h.host.db.threadMeta(thread.id)["observations"] as object)).toEqual(["1"]);
  });

  it("learn how long a cache lasts from hits and misses on both sides, and never guess", async () => {
    const h = await testHost();
    const thread = h.add({ harness: "opencode", model: "gpt" });
    h.host.db.updateThreadMeta(thread.id, (meta) => void (meta["lastTurnEnd"] = Date.now() - 20 * 60_000));
    const seen = (gap: number, cached: number, bust = false) => row({ model: "gpt", harness: "opencode", gap: gap * 1000, input: 10_000, cached, bust });
    expect(h.advice.isCold(thread)).toBe(false);
    h.observations.add([seen(600, 9_000), seen(620, 0)]);
    expect(h.observations.measuredMinutes(thread)).toBeNull();
    h.observations.add([seen(610, 9_000), seen(650, 0), seen(400, 0, true)]);
    expect(h.observations.measuredMinutes(thread)).toBe(10);
    expect(h.advice.isCold(thread)).toBe(true);
    expect(h.observations.measuredMinutes({ ...thread, model: "other" })).toBeNull();
    h.observations.add([seen(800, 9_000)]);
    expect(h.observations.measuredMinutes(thread)).toBeNull();
  });
});

  it("a Codex session is cold once its known thirty minutes pass, and not before", async () => {
    const h = await testHost();
    const thread = h.add({ harness: "codex", model: "gpt" });
    const ago = (minutes: number) => h.host.db.updateThreadMeta(thread.id, (meta) => void (meta["lastTurnEnd"] = Date.now() - minutes * 60_000));
    ago(29);
    expect(h.advice.isCold(thread)).toBe(false);
    ago(31);
    expect(h.advice.isCold(thread)).toBe(true);
  });
