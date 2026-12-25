import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { failure } from "../base/errors.ts";
import type { InstalledSkill } from "../store/settings.ts";
import {
  type CatalogEntry,
  entriesFromTree,
  folderName,
  installFromGithub,
  installRepoFromGithub,
  isSafeRelPath,
  listRepoSkills,
  locateSkillFiles,
  MAX_BYTES_PER_FILE,
  MAX_FILES_PER_SKILL,
  percentEncode,
  popular,
  type RegistryHttp,
  search,
  writeStaged,
} from "./registry.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "m4code-registry-"));
  temps.push(dir);
  return dir;
}

const enc = (text: string): Uint8Array => Buffer.from(text, "utf8");
const json = (value: unknown): Uint8Array => enc(JSON.stringify(value));

function fakeHttp(routes: Record<string, { status: number; body: Uint8Array | ReadableStream<Uint8Array> } | Error>): RegistryHttp {
  return {
    get: (url) => {
      const hit = routes[url];
      if (hit === undefined) return Effect.succeed({ status: 404, body: enc("not found") });
      if (hit instanceof Error) return Effect.fail(failure(`Network request failed: ${hit.message}`, hit));
      return Effect.succeed(hit);
    },
  };
}

function streamChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("registry pure helpers", () => {
  it("locates standard nested and root skills and keeps sibling files", () => {
    const blobs = [
      "README.md",
      "skills/agent-browser/SKILL.md",
      "skills/agent-browser/scripts/run.sh",
      "skills/agent-browser/references/guide.md",
      "skills/other/SKILL.md",
    ];
    expect(locateSkillFiles("vercel-labs/agent-browser", blobs, "agent-browser")).toEqual([
      "skills/agent-browser",
      ["SKILL.md", "scripts/run.sh", "references/guide.md"],
    ]);

    const pluginBlobs = ["plugins/m4/skills/implement/SKILL.md", "plugins/m4/skills/fix/SKILL.md"];
    expect(locateSkillFiles("o/plugins", pluginBlobs, "implement")).toEqual(["plugins/m4/skills/implement", ["SKILL.md"]]);

    const single = ["SKILL.md", "scripts/helper.py"];
    expect(locateSkillFiles("o/r", single, "anything")).toEqual(["", ["SKILL.md", "scripts/helper.py"]]);

    // The root package goes by the repository's name and leaves out the packages beside it.
    const both = ["SKILL.md", "guide.md", "skills/lint/SKILL.md", "skills/lint/rules.md"];
    expect(locateSkillFiles("o/toolkit", both, "toolkit")).toEqual(["", ["SKILL.md", "guide.md"]]);
    expect(locateSkillFiles("o/toolkit", both, "lint")?.[0]).toBe("skills/lint");
    expect(locateSkillFiles("o/toolkit", both, "missing")).toBeNull();
  });

  it("rejects unsafe relative paths", () => {
    expect(isSafeRelPath("SKILL.md")).toBe(true);
    expect(isSafeRelPath("scripts/check.sh")).toBe(true);
    expect(isSafeRelPath("../escape")).toBe(false);
    expect(isSafeRelPath("scripts/../../escape")).toBe(false);
    expect(isSafeRelPath("/etc/passwd")).toBe(false);
    expect(isSafeRelPath("")).toBe(false);
    expect(isSafeRelPath("\\windows\\evil")).toBe(false);
    expect(isSafeRelPath("a\\..\\b")).toBe(false);
    expect(isSafeRelPath("C:evil")).toBe(false);
    expect(isSafeRelPath(".")).toBe(false);
    expect(isSafeRelPath("./SKILL.md")).toBe(false);
    expect(isSafeRelPath("a\0b")).toBe(false);
  });

  it("caps files per skill at MAX_FILES_PER_SKILL and deduplicates tree entries", () => {
    const many = ["skills/big/SKILL.md", ...Array.from({ length: MAX_FILES_PER_SKILL + 10 }, (_, i) => `skills/big/f${i}.txt`)];
    const located = locateSkillFiles("o/r", many, "big");
    expect(located?.[1].length).toBe(MAX_FILES_PER_SKILL);

    const entries = entriesFromTree("o/r", ["skills/z/SKILL.md", "a/b/z/SKILL.md", "skills/a/SKILL.md", "skills/.bad/SKILL.md"]);
    expect(entries.map((e) => e.name)).toEqual(["a", "z"]);

    const entry: CatalogEntry = { source: "o/r", skillId: "good-id", name: "../bad", installs: 0, isOfficial: false };
    expect(folderName(entry)).toBe("good-id");
    expect(percentEncode("a b/é~")).toBe("a%20b%2F%C3%A9~");
  });
});

describe("registry catalog and GitHub installer", () => {
  it("lists popular skills, searches skills.sh, and falls back from owner/repo", async () => {
    const http = fakeHttp({
      "https://skills.sh/api/skills/all-time/0": {
        status: 200,
        body: json({ skills: [{ source: "o/r", skillId: "pop", name: "pop", installs: 42, isOfficial: true }] }),
      },
      "https://api.github.com/repos/acme/tools/git/trees/HEAD?recursive=1": {
        status: 200,
        body: json({ tree: [{ path: "skills/fmt/SKILL.md", type: "blob" }, { path: "skills/fmt", type: "tree" }] }),
      },
      "https://skills.sh/api/search?q=code%20review&limit=30": {
        status: 200,
        body: json({ skills: [{ source: "o/r", skillId: "rev", name: "rev" }] }),
      },
    });

    expect(await Effect.runPromise(popular(http))).toEqual([{ source: "o/r", skillId: "pop", name: "pop", installs: 42, isOfficial: true }]);
    expect(await Effect.runPromise(search("  ", http))).toHaveLength(1);
    expect(await Effect.runPromise(search("acme/tools", http))).toEqual([
      { source: "acme/tools", skillId: "fmt", name: "fmt", installs: 0, isOfficial: false },
    ]);
    expect(await Effect.runPromise(search("code review", http))).toEqual([
      { source: "o/r", skillId: "rev", name: "rev", installs: 0, isOfficial: false },
    ]);

    const shortErr = await Effect.runPromise(Effect.flip(search("a", http)));
    expect(shortErr.message).toBe("Type at least 2 characters to search skills.sh.");

    const badRepo = await Effect.runPromise(Effect.flip(listRepoSkills("not/a/repo", http)));
    expect(badRepo.message).toBe("Invalid GitHub repository “not/a/repo”.");
  });

  it("installs a skill via staging, parses frontmatter, and cleans up staging on failure", async () => {
    const store = join(tempDir(), "skills");
    const http = fakeHttp({
      "https://api.github.com/repos/o/r/git/trees/HEAD?recursive=1": {
        status: 200,
        body: json({
          tree: [
            { path: "skills/demo/SKILL.md", type: "blob" },
            { path: "skills/demo/scripts/run.sh", type: "blob" },
          ],
        }),
      },
      "https://raw.githubusercontent.com/o/r/HEAD/skills/demo/SKILL.md": {
        status: 200,
        body: enc("---\nname: demo\ndescription: Runs demo\n---\n# Demo\n"),
      },
      "https://raw.githubusercontent.com/o/r/HEAD/skills/demo/scripts/run.sh": {
        status: 200,
        body: enc("#!/bin/sh\necho hi\n"),
      },
    });

    const entry: CatalogEntry = { source: "o/r", skillId: "demo", name: "demo", installs: 0, isOfficial: false };
    const installed = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        return yield* installFromGithub(store, entry, http);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(installed).toEqual({
      name: "demo",
      source: "o/r",
      skill_id: "demo",
      description: "Runs demo",
      installed_at: 1_700_000_000,
    });
    expect(readFileSync(join(store, "demo", "scripts", "run.sh"), "utf8")).toContain("echo hi");
    expect(readdirSync(store)).toEqual(["demo"]);

    // Fallback when GitHub tree API is rate-limited (403): probes raw paths and cleans up on total miss.
    const rateLimited = fakeHttp({
      "https://api.github.com/repos/o/r/git/trees/HEAD?recursive=1": { status: 403, body: enc("rate limited") },
      "https://raw.githubusercontent.com/o/r/HEAD/.agents/skills/fallback/SKILL.md": {
        status: 200,
        body: enc("---\ndescription: Probed\n---\n"),
      },
    });
    const probed = await Effect.runPromise(
      installFromGithub(store, { source: "o/r", skillId: "fallback", name: "fallback", installs: 0, isOfficial: false }, rateLimited),
    );
    expect(probed.description).toBe("Probed");

    const missing = await Effect.runPromise(
      Effect.flip(installFromGithub(store, { source: "o/r", skillId: "nope", name: "nope", installs: 0, isOfficial: false }, rateLimited)),
    );
    expect(missing.message).toBe("Could not find SKILL.md for “nope” in o/r.");
    // No leftover `.staging-*` directories after failed install.
    expect(readdirSync(store).some((n) => n.startsWith(".staging-"))).toBe(false);
  });

  it("refuses oversized responses, unsafe staged paths, invalid entries, and repo conflicts with exact texts", async () => {
    const store = join(tempDir(), "skills");
    const overLimit = fakeHttp({
      "https://skills.sh/api/skills/all-time/0": {
        status: 200,
        body: streamChunks([new Uint8Array(MAX_BYTES_PER_FILE), new Uint8Array(1)]),
      },
    });
    const tooBig = await Effect.runPromise(Effect.flip(popular(overLimit)));
    expect(tooBig.message).toMatch(/^Reading response failed:/);

    const unsafe = await Effect.runPromise(Effect.flip(writeStaged(store, "../escape", enc("x"))));
    expect(unsafe.message).toBe("Refusing unsafe file path “../escape”.");

    const badSrc = await Effect.runPromise(
      Effect.flip(installFromGithub(store, { source: "bad", skillId: "x", name: "x", installs: 0, isOfficial: false }, overLimit)),
    );
    expect(badSrc.message).toBe("Invalid skill source “bad”.");

    const badName = await Effect.runPromise(
      Effect.flip(installFromGithub(store, { source: "o/r", skillId: "..", name: "..", installs: 0, isOfficial: false }, overLimit)),
    );
    expect(badName.message).toBe("Invalid skill name “..”.");

    const repoHttp = fakeHttp({
      "https://api.github.com/repos/o/pack/git/trees/HEAD?recursive=1": {
        status: 200,
        body: json({
          tree: [
            { path: "skills/one/SKILL.md", type: "blob" },
            { path: "skills/two/SKILL.md", type: "blob" },
          ],
        }),
      },
      "https://raw.githubusercontent.com/o/pack/HEAD/skills/one/SKILL.md": { status: 200, body: enc("---\ndescription: One\n---\n") },
      "https://raw.githubusercontent.com/o/pack/HEAD/skills/two/SKILL.md": { status: 200, body: enc("---\ndescription: Two\n---\n") },
    });

    const alreadyOne: InstalledSkill[] = [{ name: "one", source: "other/repo", skill_id: "one", description: "", installed_at: 0 }];
    const conflict = await Effect.runPromise(Effect.flip(installRepoFromGithub(store, "o/pack", alreadyOne, repoHttp)));
    expect(conflict.message).toBe("one is already installed from other/repo.");

    const bothInstalled: InstalledSkill[] = [
      { name: "one", source: "o/pack", skill_id: "one", description: "", installed_at: 0 },
      { name: "two", source: "o/pack", skill_id: "two", description: "", installed_at: 0 },
    ];
    const allDone = await Effect.runPromise(Effect.flip(installRepoFromGithub(store, "o/pack", bothInstalled, repoHttp)));
    expect(allDone.message).toBe("All skills from o/pack are already installed. Use Update repo to refresh them.");

    const dupCaseHttp = fakeHttp({
      "https://api.github.com/repos/o/dup/git/trees/HEAD?recursive=1": {
        status: 200,
        body: json({ tree: [{ path: "skills/Foo/SKILL.md", type: "blob" }, { path: "other/foo/SKILL.md", type: "blob" }] }),
      },
    });
    const dupErr = await Effect.runPromise(Effect.flip(installRepoFromGithub(store, "o/dup", [], dupCaseHttp)));
    expect(dupErr.message).toBe("Several packages in o/dup would install to foo.");

    const emptyRepo = fakeHttp({
      "https://api.github.com/repos/o/empty/git/trees/HEAD?recursive=1": { status: 200, body: json({ tree: [] }) },
    });
    const emptyErr = await Effect.runPromise(Effect.flip(installRepoFromGithub(store, "o/empty", [], emptyRepo)));
    expect(emptyErr.message).toBe("No SKILL.md packages found in o/empty.");

    // Successful repo install places both skills cleanly.
    const batch = await Effect.runPromise(installRepoFromGithub(store, "o/pack", [], repoHttp));
    expect(batch.map((s) => s.name)).toEqual(["one", "two"]);
    expect(lstatSync(join(store, "one", "SKILL.md")).isFile()).toBe(true);
    expect(lstatSync(join(store, "two", "SKILL.md")).isFile()).toBe(true);
  });

  it("aborts slow HTTP requests after the 20s global timeout", async () => {
    const hung: RegistryHttp = { get: () => Effect.never };
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.flip(popular(hung)));
        yield* TestClock.adjust("20 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(err.message).toMatch(/^Network request failed:/);
  });
});
