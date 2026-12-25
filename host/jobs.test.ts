import { existsSync, utimesSync, writeFileSync } from "node:fs";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { applyLimitPolicy, resetDeadline, resumeAtReset, resumeLimited, sweep, wakeSnoozed } from "./jobs.ts";
import { closeTestHosts, testHost, type TestHost } from "./test-host.ts";

afterEach(closeTestHosts);

const limited = (h: TestHost, rest: Parameters<TestHost["add"]>[0] = {}) => h.add({ status: "limited", lastActivity: Date.now() - 10_000, ...rest });
const window = (h: TestHost, id: string, used: number, resetsAt: number, minutes: number | null = 300, harness = "claude") =>
  h.host.db.saveUsageWindow(harness, id, id, used, resetsAt, minutes);

describe("a session at its limit", () => {
  it("waits for the spent window only, and a newer reading cannot erase its reset", async () => {
    const h = await testHost();
    const thread = limited(h);
    const reset = Date.now() - 1_000;
    window(h, "seven_day", 30, reset + 900_000, null);
    expect(resetDeadline(h.host, thread)).toBeNull();
    window(h, "five_hour", 100, reset);
    expect(resetDeadline(h.host, thread)).toBe(reset);
    window(h, "five_hour", 1, reset + 18_000_000);
    expect(resetDeadline(h.host, thread)).toBe(reset);
    expect([h.host.db.claimLimitResume(thread.id), h.host.db.claimLimitResume(thread.id), h.host.db.limitReset(thread.id)]).toEqual([true, false, null]);
  });

  it("sees a window that rolled over while the host slept", async () => {
    const h = await testHost();
    const thread = limited(h);
    const start = Date.now() - 5_000;
    window(h, "five_hour", 1, start + 300 * 60_000);
    expect(resetDeadline(h.host, thread)).toBe(start);
  });

  it("is not held up by another model group's window", async () => {
    const h = await testHost();
    const thread = limited(h, { harness: "antigravity", model: "gemini-3-pro" });
    const reset = Date.now() + 60_000;
    window(h, "other-models-seven_day", 100, reset + 900_000, null, "antigravity");
    expect(resetDeadline(h.host, thread)).toBeNull();
    window(h, "gemini-models-five_hour", 100, reset, 300, "antigravity");
    expect(resetDeadline(h.host, thread)).toBe(reset);
  });

  it("carries on at its reset when asked to, for that limit only", async () => {
    const h = await testHost();
    const { host } = h;
    const [asked, left, closed] = [limited(h), limited(h), limited(h)];
    host.db.setStamp(closed.id, "closed", 1);
    const ask = (id: string, on: boolean) => Effect.runPromise(Effect.match(resumeAtReset(host, id, on), { onFailure: (error) => error.message, onSuccess: () => null }));
    expect(await ask(asked.id, true)).toBe("The agent has not said when this limit resets.");
    const reset = Date.now() + 60_000;
    window(h, "five_hour", 100, reset);
    expect([await ask(asked.id, true), await ask(closed.id, true), await ask(left.id, true), await ask(left.id, false)]).toEqual([null, null, null, null]);
    const row = (id: string) => host.live.decorate(host.db.thread(id)!);
    expect([row(asked.id), row(left.id)]).toMatchObject([{ limitResetsAt: reset, resumes: true }, { limitResetsAt: reset, resumes: false }]);
    resumeLimited(host, reset - 1);
    expect(host.sessions.ids).toEqual([]);
    resumeLimited(host, reset);
    expect(host.sessions.ids).toEqual([asked.id]);
    await expect.poll(() => h.agents[0]?.prompts.length).toBe(1);
    expect(h.agents[0]?.promptText(0)).toContain("Continue where you left off.");
    expect(h.events).toContainEqual(expect.objectContaining({ type: "notify", kind: "info", title: "Carrying on" }));
    // The next limit starts with nothing asked.
    await Effect.runPromise(host.sessions.stopAll(1_000));
    host.db.setStatus(asked.id, "limited", null, false);
    window(h, "five_hour", 100, reset + 600_000);
    resumeLimited(host, reset);
    expect(row(asked.id)).toMatchObject({ limitResetsAt: reset + 600_000, resumes: false });
  });

  it("carries on by itself with that setting, but never a subagent", async () => {
    const h = await testHost();
    h.host.settings.set([["limit_policy", { kind: "autoResume" }]], false);
    const [main] = [limited(h), limited(h, { parentId: "someone" })];
    window(h, "five_hour", 100, Date.now() + 1_000);
    resumeLimited(h.host, Date.now() + 2_000);
    expect(h.host.sessions.ids).toEqual([main?.id]);
  });

  it("does not hand off back to the same spent harness", async () => {
    const h = await testHost();
    h.host.settings.set([["limit_policy", { kind: "handoff", harness: "claude", model: null }]], false);
    const thread = limited(h, { harness: "claude" });
    applyLimitPolicy(h.host, thread.id);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(h.host.sessions.ids).toEqual([]);
    expect(h.host.db.thread(thread.id)?.status).toBe("limited");
  });
});

describe("tidying up", () => {
  it("a snooze that passed ends, and a later one stays", async () => {
    const h = await testHost();
    const [past, later] = [h.add(), h.add()];
    h.host.db.setStamp(past.id, "snoozed", 5);
    h.host.db.setStamp(later.id, "snoozed", 50);
    wakeSnoozed(h.host, 10);
    expect([h.host.db.thread(past.id)?.snoozedUntil, h.host.db.thread(later.id)?.snoozedUntil]).toEqual([null, 50]);
  });

  it("an old upload nothing refers to goes; a new one and one in use stay", async () => {
    const h = await testHost();
    const { attachments, db } = h.host;
    const thread = h.add();
    const old = new Date(Date.now() - 25 * 3_600_000);
    for (const name of ["used", "unused", "new", "half.partial"]) {
      writeFileSync(attachments.path(name), "x");
      if (name !== "new") utimesSync(attachments.path(name), old, old);
    }
    db.addAttachment("a", "used", "a.txt", "text/plain", 1);
    db.claimAttachment("a", thread.id);
    await Effect.runPromise(sweep(h.host));
    expect(["used", "unused", "new", "half.partial"].map((name) => existsSync(attachments.path(name)))).toEqual([true, false, true, false]);
  });
});
