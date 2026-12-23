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
  sa.recordRemove("review-skill");
  await Effect.runPromise(sb.apply(sa.build()));
  expect(b.host.settings.current.skills.installed).toEqual([]);
  const incoming = { ...sa.build(), settings: { scale: { value: 110, updatedAt: Number.MAX_SAFE_INTEGER, origin: "future" } } };
  await Effect.runPromise(sb.apply(incoming));
  sb.recordChange("scale", 120);
  expect(sb.build().settings["scale"]?.updatedAt).toBe(301001);
});

test("the client lists the same shared settings as the host", () => {
  const writer = readFileSync(join(import.meta.dirname, "../../src/settings/writer.ts"), "utf8");
  const list = writer.split("SHARED_SETTING_PATHS = new Set<string>([")[1]!.split("]);")[0]!;
  const client = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  expect(client).toEqual(SHARED_SETTINGS);
});
