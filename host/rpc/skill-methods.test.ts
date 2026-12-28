import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Deferred, Effect, Fiber, Semaphore } from "effect";
import { expect, test } from "vite-plus/test";

import type { Client } from "../server/client.ts";
import type { SkillTarget } from "../skills/skills.ts";
import type { RegistryHttp } from "../skills/registry.ts";
import { defaultSettings } from "../store/settings.ts";
import { createSkillMethods } from "./skill-methods.ts";

const client: Client = {
  connection: "a",
  identity: { device: null, scopes: ["read", "write"] },
  subscriptions: new Set(),
  appends: false,
  lazyImages: false,
  isGone: () => false,
};
const target: SkillTarget = {
  harness: "claude",
  name: "Claude",
  configRoot: (home) => join(home, ".claude"),
  globalSkills: (home) => join(home, ".claude/skills"),
  projectSkills: ".claude/skills",
  copiesSkills: false,
};

function fixture(http?: RegistryHttp) {
  const data = mkdtempSync(join(tmpdir(), "skill-methods-"));
  const home = join(data, "home");
  const project = join(data, "proj");
  mkdirSync(home);
  mkdirSync(project);
  const settings = defaultSettings();
  const records: string[] = [];
  let pushes = 0;
  const background: Effect.Effect<unknown>[] = [];
  let sharedLock!: Semaphore.Semaphore;
  const seed = (name: string) => {
    mkdirSync(join(data, "skills", name), { recursive: true });
    writeFileSync(join(data, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Desc for ${name}\n---\nBody\n`);
    settings.skills.installed.push({ name, source: "owner/repo", skill_id: name, description: "fallback", installed_at: 1 });
  };
  const make = Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    sharedLock = lock;
    return createSkillMethods(
      {
        data,
        settings: {
          current: settings,
          set: (updates) => {
            for (const [, value] of updates) settings.skills = value as typeof settings.skills;
            return null;
          },
        },
        db: { projects: () => [{ id: "p", path: project }] },
        peers: {
          schedulePush: () => {
            pushes++;
          },
        },
        fork: (effect) => {
          background.push(effect);
        },
      },
      {
        home: () => home,
        targets: [target],
        lock,
        recordUpsert: (skill) => {
          records.push(`upsert:${skill.name}`);
        },
        recordRemove: (name) => {
          records.push(`remove:${name}`);
        },
        http: http ?? {
          get: () => {
            throw new Error("unexpected network request");
          },
        },
      },
    );
  });
  return {
    data,
    home,
    project,
    settings,
    seed,
    make,
    records,
    background,
    lock: () => sharedLock,
    pushes: () => pushes,
    cleanup: () => rmSync(data, { recursive: true, force: true }),
  };
}

test("skills list and toggle respect global and project scopes", async () => {
  const f = fixture();
  try {
    f.seed("alpha");
    const methods = await Effect.runPromise(f.make);
    const call = (method: string, params: unknown) => Effect.runPromise(methods.area(client, method, params));
    await call("skills.toggle", { name: "alpha", enabled: true });
    expect(await call("skills.list", {})).toEqual([
      {
        name: "alpha",
        source: "owner/repo",
        skillId: "alpha",
        description: "Desc for alpha",
        path: join(f.data, "skills/alpha"),
        enabled: true,
        globalEnabled: true,
      },
    ]);
    expect(await call("skills.list", { projectId: "p" })).toMatchObject([{ enabled: false, globalEnabled: true }]);
    await call("skills.toggle", { name: "alpha", enabled: true, projectId: "p" });
    expect(await call("skills.list", { projectId: "p" })).toMatchObject([{ enabled: true }]);
    await call("skills.uninstall", { name: "alpha" });
    expect(existsSync(join(f.data, "skills/alpha"))).toBe(false);
    expect(await call("skills.list", {})).toEqual([]);
    expect(f.settings.skills.project_enabled).toEqual({});
    expect(f.records).toEqual(["upsert:alpha", "remove:alpha"]);
    expect(f.pushes()).toBe(3);
  } finally {
    f.cleanup();
  }
});

test("refusals, null defaults, sorting and update no-op keep settings and peers intact", async () => {
  const f = fixture();
  try {
    f.seed("zeta");
    f.seed("alpha");
    const methods = await Effect.runPromise(f.make);
    const call = (method: string, params: unknown) => Effect.runPromise(methods.area(client, method, params));
    expect(await call("skills.list", null)).toMatchObject([{ name: "alpha" }, { name: "zeta" }]);
    expect(await call("skills.list", { projectId: "missing" })).toMatchObject([{ enabled: false }, { enabled: false }]);
    for (const [method, params, message] of [
      ["skills.toggle", { name: "absent", enabled: true }, "There is no skill called absent."],
      ["skills.toggle", { name: "alpha", enabled: true, projectId: "missing" }, "Project not found."],
      ["skills.repo", { projectId: "missing" }, "Project not found."],
      ["skills.uninstall", { name: "absent" }, "There is no skill called absent."],
    ] as const)
      expect(await Effect.runPromise(methods.area(client, method, params).pipe(Effect.result))).toMatchObject({
        _tag: "Failure",
        failure: { code: "not_found", message },
      });
    expect(await call("skills.update", { names: ["missing"] })).toEqual({ updated: 0, failures: [] });
    const entry = { source: "owner/repo", name: "alpha", skillId: "alpha", installs: 0, isOfficial: false };
    expect(await Effect.runPromise(methods.area(client, "skills.install", { entry }).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { code: "bad_request", message: "This skill is already installed." },
    });
    expect(
      await Effect.runPromise(
        methods.area(client, "skills.install", { entry: { ...entry, source: "other/repo" } }).pipe(Effect.result),
      ),
    ).toMatchObject({
      _tag: "Failure",
      failure: { code: "bad_request", message: "A skill with this name is already installed from owner/repo." },
    });
    expect(f.records).toEqual([]);
    expect(f.pushes()).toBe(0);
  } finally {
    f.cleanup();
  }
});

test("background sync skips empty work, shares the peer lock and reads the latest config", async () => {
  const f = fixture();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const methods = yield* f.make;
          methods.syncSkills(null);
          expect(f.background).toEqual([]);
          f.seed("alpha");
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const peer = yield* f
            .lock()
            .withPermit(
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                f.settings.skills.global_enabled = ["alpha"];
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          methods.syncSkills("claude");
          const done = yield* Deferred.make<void>();
          const syncing = yield* f.background[0]!.pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.forkScoped);
          yield* Effect.yieldNow;
          expect(yield* Deferred.isDone(done)).toBe(false);
          expect(existsSync(join(f.home, ".claude/skills/alpha"))).toBe(false);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(peer);
          yield* Fiber.join(syncing);
          expect(existsSync(join(f.home, ".claude/skills/alpha/SKILL.md"))).toBe(true);
          const a = yield* methods.area(client, "skills.toggle", { name: "alpha", enabled: false }).pipe(Effect.forkScoped);
          const b = yield* methods
            .area(client, "skills.toggle", { name: "alpha", enabled: true, projectId: "p" })
            .pipe(Effect.forkScoped);
          yield* Fiber.join(a);
          yield* Fiber.join(b);
          expect(f.settings.skills.global_enabled).toEqual([]);
          expect(f.settings.skills.project_enabled).toEqual({ p: ["alpha"] });
          expect(existsSync(join(f.project, ".claude/skills/alpha/SKILL.md"))).toBe(true);
        }),
      ),
    );
  } finally {
    f.cleanup();
  }
});

test("catalog, install and update use registry transport and preserve partial update failures", async () => {
  const requests: string[] = [];
  const pkt = (payload: string): string => (payload.length + 4).toString(16).padStart(4, "0") + payload;
  const revision = "0123456789abcdef0123456789abcdef01234567";
  const advertisement = Buffer.from(
    pkt("# service=git-upload-pack\n") + "0000" + pkt(`${revision} HEAD\0symref=HEAD:refs/heads/main\n`) + "0000",
  );
  const http: RegistryHttp = {
    get: (url) =>
      Effect.sync(() => {
        requests.push(url);
        if (url.includes("skills.sh"))
          return {
            status: 200,
            body: Buffer.from(
              JSON.stringify({
                skills: [{ source: "owner/repo", skillId: "alpha", name: "alpha", installs: 3, isOfficial: true }],
              }),
            ),
          };
        if (url.includes("info/refs")) return { status: 200, body: advertisement };
        if (url.includes("api.github.com"))
          return {
            status: 200,
            body: Buffer.from(
              JSON.stringify({
                tree: [
                  { path: "skills/alpha/SKILL.md", type: "blob" },
                  { path: "skills/beta/SKILL.md", type: "blob" },
                ],
              }),
            ),
          };
        if (url.includes("beta")) return { status: 404, body: Buffer.from("") };
        return { status: 200, body: Buffer.from("---\nname: alpha\ndescription: downloaded\n---\n") };
      }),
  };
  const f = fixture(http);
  try {
    const methods = await Effect.runPromise(f.make);
    const call = (method: string, params: unknown) => Effect.runPromise(methods.area(client, method, params));
    expect(await call("skills.catalog", null)).toMatchObject([{ installs: 3, isOfficial: true }]);
    await call("skills.catalog", { query: "  hello  " });
    expect(requests.at(-1)).toContain("q=hello&limit=30");
    const installed = await call("skills.install", {
      entry: { source: "owner/repo", name: "alpha", skillId: "alpha", installs: 0, isOfficial: false },
      projectId: "missing",
    });
    expect(installed).toMatchObject({ name: "alpha", description: "downloaded", enabled: true, globalEnabled: true });
    f.seed("beta");
    const result = await call("skills.update", { names: ["beta", "alpha", "alpha"] });
    expect(result).toMatchObject({ updated: 1 });
    expect(result).toHaveProperty("failures", ["beta: Downloading skills/beta/SKILL.md returned HTTP 404"]);
    expect(f.settings.skills.global_enabled).toEqual(["alpha"]);
  } finally {
    f.cleanup();
  }
});

test("skills repo lists skills shipped by project", async () => {
  const f = fixture();
  try {
    const dir = join(f.project, ".claude/skills/local-skill");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: local-skill\ndescription: Shipped in repo\n---\n");
    const methods = await Effect.runPromise(f.make);
    expect(await Effect.runPromise(methods.area(client, "skills.repo", { projectId: "p" }))).toEqual([
      { name: "local-skill", description: "Shipped in repo", folder: join(".claude", "skills") },
    ]);
  } finally {
    f.cleanup();
  }
});
