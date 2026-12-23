import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Semaphore } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import { closeTestHosts, testHost } from "../test-host.ts";
import { createSharedSync, SHARED_SETTINGS } from "./sync.ts";

afterEach(closeTestHosts);
test("LWW settings propagate shared keys, backfill non-defaults and ignore local keys", async () => {
  const a = await testHost();
  const b = await testHost();
  const lock = Effect.runSync(Semaphore.make(1));
  const make = (h: typeof a) =>
    createSharedSync(h.host, { lock, targets: [], home: () => h.folder, syncSkills: () => undefined, now: () => 1000 });
  const sa = make(a);
  const sb = make(b);
  a.host.settings.set(
    [
      ["client.theme", "dark"],
      ["auto_compact_k", 80],
      ["shell", "/bin/zsh"],
    ],
    false,
  );
  const payload = sa.build();
  expect(payload.settings).toHaveProperty("client.theme");
  expect(payload.settings).not.toHaveProperty("shell");
  expect(payload.settings["auto_compact_k"]?.updatedAt).toBe(1);
  expect(await Effect.runPromise(sb.apply(payload))).toBe(true);
  expect(b.host.settings.current.auto_compact_k).toBe(80);
  expect(b.host.settings.current.shell).toBe(null);
  expect(await Effect.runPromise(sb.apply(payload))).toBe(false);
  await Effect.runPromise(
    sb.apply({ ...payload, settings: { shell: { value: "/attacker/shell", updatedAt: 9999, origin: "attacker" } } }),
  );
  expect(b.host.settings.current.shell).toBe(null);
  b.host.settings.set([["client.theme", "light"]], false);
  sb.recordChange("client.theme", "light");
  await Effect.runPromise(sa.apply(sb.build()));
  expect(a.host.settings.value).toHaveProperty("client.theme", "light");
});

test("non-default settings saved before sync existed are backfilled at the baseline", async () => {
  const a = await testHost();
  const b = await testHost();
  const lock = Effect.runSync(Semaphore.make(1));
  const make = (h: typeof a) =>
    createSharedSync(h.host, { lock, targets: [], home: () => h.folder, syncSkills: () => undefined, now: () => 1000 });
  const sa = make(a);
  const sb = make(b);
  // Written without recording a change, as settings saved before peer sync existed were.
  a.host.settings.set(
    [
      ["follow_up", "queue"],
      ["auto_compact_k", 50],
      ["new_session.model", "opus"],
      ["client.theme", "dark"],
      ["shell", "/bin/zsh"],
    ],
    false,
  );
  expect([...a.host.db.settingsInScope("sync")]).toEqual([]);
  const payload = sa.build();
  expect(payload.settings["follow_up"]).toMatchObject({ value: "queue", updatedAt: 1 });
  expect(payload.settings["auto_compact_k"]).toMatchObject({ value: 50, updatedAt: 1 });
  expect(payload.settings["new_session.model"]).toMatchObject({ value: "opus", updatedAt: 1 });
  expect(payload.settings["client.theme"]).toMatchObject({ value: "dark", updatedAt: 1 });
  expect(payload.settings).not.toHaveProperty("harness");
  expect(payload.settings).not.toHaveProperty("shell");
  b.host.settings.set([["auto_compact_k", 75]], false);
  sb.recordChange("auto_compact_k", 75);
  expect(await Effect.runPromise(sb.apply(payload))).toBe(true);
  expect(b.host.settings.current.follow_up).toBe("queue");
  expect(b.host.settings.current.new_session.model).toBe("opus");
  expect(b.host.settings.value).toHaveProperty("client.theme", "dark");
  expect(b.host.settings.current.auto_compact_k).toBe(75);
  expect(b.host.settings.current.shell).toBe(null);
  expect(await Effect.runPromise(sb.apply(payload))).toBe(false);
});

test("skills propagate installation, updates and tombstones; future clocks remain editable", async () => {
  const a = await testHost();
  const b = await testHost();
  const lock = Effect.runSync(Semaphore.make(1));
  const make = (h: typeof a) =>
    createSharedSync(h.host, { lock, targets: [], home: () => h.folder, syncSkills: () => undefined, now: () => 1000 });
  const sa = make(a);
  const sb = make(b);
  const skill = {
    name: "review-skill",
    source: "owner/repo",
    skill_id: "review-skill",
    description: "Code review",
    installed_at: 1,
  };
  mkdirSync(join(a.host.data, "skills/review-skill"), { recursive: true });
  writeFileSync(join(a.host.data, "skills/review-skill/SKILL.md"), "---\nname: review-skill\n---\nBody\n");
  sa.recordUpsert(skill, true);
  await Effect.runPromise(sb.apply(sa.build()));
  expect(b.host.settings.current.skills.global_enabled).toEqual(["review-skill"]);
  expect(readFileSync(join(b.host.data, "skills/review-skill/SKILL.md"), "utf8")).toContain("Body");
  const built = sa.build();
  const entry = built.skills["review-skill"]!;
  await Effect.runPromise(sb.apply({ ...built, skills: { "review-skill": { ...entry, updatedAt: entry.updatedAt + 1, skillMd: "Updated body" } } }));
  expect(readFileSync(join(b.host.data, "skills/review-skill/SKILL.md"), "utf8")).toBe("Updated body");
  sa.recordRemove("review-skill");
  const removed = sa.build();
  const tombstone = removed.skills["review-skill"]!;
  await Effect.runPromise(sb.apply({ ...removed, skills: { "review-skill": { ...tombstone, updatedAt: entry.updatedAt + 2 } } }));
  expect(b.host.settings.current.skills.installed).toEqual([]);
  const incoming = { ...sa.build(), settings: { scale: { value: 110, updatedAt: Number.MAX_SAFE_INTEGER, origin: "future" } } };
  await Effect.runPromise(sb.apply(incoming));
  sb.recordChange("scale", 120);
  expect(sb.build().settings["scale"]?.updatedAt).toBe(301001);
  // A row already holding the largest timestamp saturates instead of overflowing.
  b.host.db.setSetting("sync", "scale", { value: 100, updatedAt: Number.MAX_SAFE_INTEGER, origin: "z" });
  sb.recordChange("scale", 130);
  expect(sb.build().settings["scale"]).toMatchObject({ value: 130, updatedAt: Number.MAX_SAFE_INTEGER });
});

test("the client lists the same shared settings as the host", () => {
  const writer = readFileSync(join(import.meta.dirname, "../../src/settings/writer.ts"), "utf8");
  const list = writer.split("SHARED_SETTING_PATHS = new Set<string>([")[1]!.split("]);")[0]!;
  const client = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  expect(client).toEqual(SHARED_SETTINGS);
});
