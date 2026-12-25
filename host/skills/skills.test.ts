import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { linkDir } from "../platform/links.ts";
import { defaultSettings, type InstalledSkill, type SkillsConfig } from "../store/settings.ts";
import type { CatalogEntry } from "./registry.ts";
import {
  activeHarnesses,
  catalogEntryOf,
  catalogStatus,
  configCatalogStatus,
  isGlobal,
  isInstalled,
  isManagedCopy,
  isManagedLink,
  isProject,
  parseFrontmatter,
  removeSkill,
  repoSkills,
  setGlobalSkill,
  setProjectSkill,
  type SkillTarget,
  syncAll,
  syncDir,
  uninstall,
  upsertSkill,
  validSkillName,
  validSource,
} from "./skills.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "m4code-skills-"));
  temps.push(dir);
  return dir;
}

/** Harness targets matching the five adapters in m4code, with `home` passed explicitly so tests never touch real homes. */
const TARGETS: readonly SkillTarget[] = [
  {
    harness: "claude",
    name: "Claude Code",
    configRoot: (home) => join(home, ".claude"),
    globalSkills: (home) => join(home, ".claude", "skills"),
    projectSkills: ".claude/skills",
    copiesSkills: false,
  },
  {
    harness: "codex",
    name: "Codex",
    configRoot: (home) => join(home, ".codex"),
    globalSkills: (home) => join(home, ".agents", "skills"),
    projectSkills: ".agents/skills",
    copiesSkills: false,
  },
  {
    harness: "opencode",
    name: "OpenCode",
    configRoot: (home) => join(home, ".config", "opencode"),
    globalSkills: (home) => join(home, ".config", "opencode", "skills"),
    projectSkills: ".opencode/skills",
    copiesSkills: false,
  },
  {
    harness: "antigravity",
    name: "Antigravity",
    configRoot: (home) => join(home, ".gemini", "config"),
    globalSkills: (home) => join(home, ".gemini", "config", "skills"),
    projectSkills: ".agents/skills",
    copiesSkills: true,
  },
  {
    harness: "vibe",
    name: "Vibe",
    configRoot: (home) => join(home, ".vibe"),
    globalSkills: (home) => join(home, ".vibe", "skills"),
    projectSkills: ".vibe/skills",
    copiesSkills: false,
  },
];

const targetOf = (harness: SkillTarget["harness"]): SkillTarget => TARGETS.find((t) => t.harness === harness)!;
const emptyConfig = (): SkillsConfig => ({ installed: [], global_enabled: [], project_enabled: {} });

function writeSkill(root: string, name: string, description = "Test skill"): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
  return dir;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function existsLstat(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

describe("skills validation and parsing", () => {
  it("valid names and sources reject traversal", () => {
    expect(validSkillName("agent-browser")).toBe(true);
    expect(validSkillName("my_skill.v2")).toBe(true);
    expect(validSkillName("")).toBe(false);
    expect(validSkillName("..")).toBe(false);
    expect(validSkillName("../etc")).toBe(false);
    expect(validSkillName("a/b")).toBe(false);
    expect(validSkillName(".hidden")).toBe(false);
    expect(validSkillName("a".repeat(128))).toBe(true);
    expect(validSkillName("a".repeat(129))).toBe(false);
    expect(validSkillName("foo..bar")).toBe(false);
    expect(validSkillName("-leading-dash")).toBe(false);

    expect(validSource("vercel-labs/agent-browser")).toBe(true);
    expect(validSource(".github/skills")).toBe(true);
    expect(validSource("no-slash")).toBe(false);
    expect(validSource("a/b/c")).toBe(false);
    expect(validSource("../evil")).toBe(false);
    expect(validSource("owner/..")).toBe(false);
    expect(validSource("owner/.")).toBe(false);
    expect(validSource("owner/a..b")).toBe(false);
    expect(validSource(`${"a".repeat(101)}/repo`)).toBe(false);
  });

  it("parses YAML frontmatter including BOM, quotes, multiline blocks and CRLF", () => {
    expect(parseFrontmatter("\ufeff---\r\nname: 'demo'\r\ndescription: \"Hello: world\"\r\n---\r\nbody")).toEqual(["demo", "Hello: world"]);
    expect(parseFrontmatter("---\n# comment\nname: alpha\ndescription: >-\n  first line\n\n  second line\n...\n")).toEqual([
      "alpha",
      "first line second line",
    ]);
    expect(parseFrontmatter("---\ndescription: |\n  line one\n  line two\n---\n")).toEqual([null, "line one line two"]);
    expect(parseFrontmatter("no frontmatter")).toEqual([null, null]);
    expect(parseFrontmatter("---\nname: unclosed\n")).toEqual([null, null]);
    expect(parseFrontmatter('---\nname: ""\ndescription: "\n---\n')).toEqual([null, '"']);
  });

  it("tracks catalog status and config mutations in sorted order", () => {
    const cfg = emptyConfig();
    const alpha: InstalledSkill = { name: "beta", source: "Owner/Repo", skill_id: "beta-id", description: "B", installed_at: 1 };
    const zeta: InstalledSkill = { name: "alpha", source: "other/repo", skill_id: "alpha", description: "A", installed_at: 2 };
    upsertSkill(cfg, alpha);
    upsertSkill(cfg, zeta);
    expect(cfg.installed.map((s) => s.name)).toEqual(["alpha", "beta"]);
    expect(isInstalled(cfg, "alpha")).toBe(true);
    expect(isInstalled(cfg, "gamma")).toBe(false);

    const sameEntry: CatalogEntry = { source: "owner/repo", skillId: "beta-id", name: "beta", installs: 10, isOfficial: true };
    const collision: CatalogEntry = { source: "third/repo", skillId: "other", name: "BETA", installs: 0, isOfficial: false };
    const fresh: CatalogEntry = { source: "third/repo", skillId: "fresh", name: "fresh", installs: 0, isOfficial: false };
    expect(configCatalogStatus(cfg, sameEntry)).toEqual({ kind: "installed" });
    expect(catalogStatus(cfg.installed, collision)).toEqual({ kind: "nameInUse", owner: "Owner/Repo" });
    expect(catalogStatus(cfg.installed, fresh)).toEqual({ kind: "available" });
    expect(catalogEntryOf(alpha)).toEqual({ source: "Owner/Repo", skillId: "beta-id", name: "beta", installs: 0, isOfficial: false });

    setGlobalSkill(cfg, "beta", true);
    setGlobalSkill(cfg, "alpha", true);
    setGlobalSkill(cfg, "alpha", true);
    expect(cfg.global_enabled).toEqual(["alpha", "beta"]);
    expect(isGlobal(cfg, "alpha")).toBe(true);

    setProjectSkill(cfg, "p1", "beta", true);
    expect(isProject(cfg, "p1", "beta")).toBe(true);
    setProjectSkill(cfg, "p1", "beta", false);
    expect(cfg.project_enabled).toEqual({});

    setProjectSkill(cfg, "p1", "beta", true);
    expect(removeSkill(cfg, "beta")).toBe(true);
    expect(removeSkill(cfg, "beta")).toBe(false);
    expect(cfg.installed.map((s) => s.name)).toEqual(["alpha"]);
    expect(cfg.global_enabled).toEqual(["alpha"]);
    expect(cfg.project_enabled).toEqual({});
  });

  it("selects active harnesses from enabled, default, extra, subagents and disk config", () => {
    const tmp = tempDir();
    const home = join(tmp, "home");
    mkdirSync(join(home, ".vibe"), { recursive: true });
    const subagents = defaultSettings().custom_subagents;
    subagents.codex = false;
    subagents.opencode = false;
    subagents.antigravity = false;
    subagents.vibe = false;
    expect(activeHarnesses(TARGETS, ["codex"], "claude", subagents, home, "opencode")).toEqual(["claude", "codex", "opencode", "vibe"]);
    subagents.antigravity = true;
    expect(activeHarnesses(TARGETS, [], "claude", subagents, home, null)).toEqual(["claude", "antigravity", "vibe"]);
  });
});

describe("skills sync, repo skills and uninstall", () => {
  it("sync links only active harnesses and never touches user folders", async () => {
    const tmp = tempDir();
    const store = join(tmp, "store");
    const home = join(tmp, "home");
    const project = join(tmp, "proj");
    mkdirSync(project, { recursive: true });
    writeSkill(store, "alpha");
    writeSkill(store, "beta");

    const claudeGlobal = targetOf("claude").globalSkills(home);
    const userSkill = join(claudeGlobal, "hand-made");
    mkdirSync(userSkill, { recursive: true });
    writeFileSync(join(userSkill, "SKILL.md"), "user");

    const cfg = emptyConfig();
    setGlobalSkill(cfg, "alpha", true);
    setProjectSkill(cfg, "p1", "beta", true);

    const active = ["claude", "antigravity", "vibe"] as const;
    expect(await Effect.runPromise(syncAll(TARGETS, store, home, active, cfg, [["p1", project]]))).toEqual([]);
    expect(isFile(join(claudeGlobal, "alpha", "SKILL.md"))).toBe(true);
    expect(isFile(join(project, targetOf("claude").projectSkills, "beta", "SKILL.md"))).toBe(true);
    expect(isFile(join(home, ".vibe", "skills", "alpha", "SKILL.md"))).toBe(true);
    expect(isFile(join(project, ".vibe", "skills", "beta", "SKILL.md"))).toBe(true);
    expect(existsLstat(targetOf("codex").globalSkills(home))).toBe(false);
    expect(readFileSync(join(userSkill, "SKILL.md"), "utf8")).toBe("user");

    setGlobalSkill(cfg, "alpha", false);
    expect(await Effect.runPromise(syncAll(TARGETS, store, home, active, cfg, [["p1", project]]))).toEqual([]);
    expect(existsLstat(join(claudeGlobal, "alpha"))).toBe(false);
    expect(isFile(join(store, "alpha", "SKILL.md"))).toBe(true);
    expect(isFile(join(userSkill, "SKILL.md"))).toBe(true);

    await Effect.runPromise(uninstall(TARGETS, store, home, "beta", [project]));
    expect(existsLstat(join(project, targetOf("claude").projectSkills, "beta"))).toBe(false);
    expect(existsLstat(join(store, "beta"))).toBe(false);
  });

  it("antigravity uses real copied dirs and migrates legacy links", async () => {
    const tmp = tempDir();
    const store = join(tmp, "store");
    const home = join(tmp, "home");
    const project = join(tmp, "proj");
    mkdirSync(project, { recursive: true });
    const src = writeSkill(store, "autonomy");
    mkdirSync(join(src, ".git"), { recursive: true });
    writeFileSync(join(src, ".git", "HEAD"), "ref: refs/heads/main\n");

    const agyGlobal = targetOf("antigravity").globalSkills(home);
    mkdirSync(agyGlobal, { recursive: true });
    const legacyLink = join(agyGlobal, "autonomy");
    linkDir(join(store, "autonomy"), legacyLink);

    const cfg = emptyConfig();
    setGlobalSkill(cfg, "autonomy", true);
    setProjectSkill(cfg, "p1", "autonomy", true);
    expect(await Effect.runPromise(syncAll(TARGETS, store, home, ["antigravity"], cfg, [["p1", project]]))).toEqual([]);

    const globalMeta = lstatSync(legacyLink);
    expect(globalMeta.isDirectory() && !globalMeta.isSymbolicLink()).toBe(true);
    expect(isManagedCopy(legacyLink, store)).toBe(true);
    expect(existsLstat(join(legacyLink, ".git"))).toBe(false);
    expect(await Effect.runPromise(repoSkills(TARGETS, store, project))).toEqual([]);
  });

  it("projects shared .agents/skills repo skills and prunes only m4code-created links", async () => {
    const tmp = tempDir();
    const store = join(tmp, "store");
    const home = join(tmp, "home");
    const project = join(tmp, "proj");
    mkdirSync(store, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeSkill(join(project, ".agents", "skills"), "shared-one", "From shared");
    writeSkill(join(project, ".claude", "skills"), "claude-only", "From claude");

    // A repo-owned symlink in `.claude/skills` must never be pruned.
    const external = writeSkill(tmp, "external-skill", "External");
    mkdirSync(join(project, ".claude", "skills"), { recursive: true });
    const repoLink = join(project, ".claude", "skills", "repo-link");
    linkDir(external, repoLink);

    const cfg = emptyConfig();
    expect(await Effect.runPromise(syncAll(TARGETS, store, home, ["claude"], cfg, [["p1", project]]))).toEqual([]);
    expect(isFile(join(project, ".claude", "skills", "shared-one", "SKILL.md"))).toBe(true);
    expect(isFile(join(store, ".shared-links.json"))).toBe(true);

    // Repo skills list each skill once, excluding projected symlinks from `.agents/skills`.
    const found = await Effect.runPromise(repoSkills(TARGETS, store, project));
    expect(found.map((s) => s.name)).toEqual(["claude-only", "repo-link", "shared-one"]);

    // Removing the shared repo skill prunes our projection while keeping the repo-owned symlink.
    rmSync(join(project, ".agents", "skills", "shared-one"), { recursive: true, force: true });
    expect(await Effect.runPromise(syncAll(TARGETS, store, home, ["claude"], cfg, [["p1", project]]))).toEqual([]);
    expect(existsLstat(join(project, ".claude", "skills", "shared-one"))).toBe(false);
    expect(existsLstat(repoLink)).toBe(true);
  });

  it("recognizes sibling dev/release store roots and cleans legacy codex folders", async () => {
    const tmp = tempDir();
    const devStore = join(tmp, "m4rocks", "m4code Dev", "data", "skills");
    const relStore = join(tmp, "m4rocks", "m4code", "data", "skills");
    const home = join(tmp, "home");
    const project = join(tmp, "proj");
    mkdirSync(project, { recursive: true });
    writeSkill(devStore, "shared");
    writeSkill(relStore, "shared");

    const claudeGlobal = targetOf("claude").globalSkills(home);
    mkdirSync(claudeGlobal, { recursive: true });
    const devLink = join(claudeGlobal, "shared");
    linkDir(join(devStore, "shared"), devLink);
    expect(isManagedLink(devLink, relStore)).toBe(true);

    // Legacy `.codex/skills` link is cleaned up while user files stay.
    const legacyCodex = join(home, ".codex", "skills");
    mkdirSync(legacyCodex, { recursive: true });
    linkDir(join(relStore, "shared"), join(legacyCodex, "shared"));
    const userCodex = writeSkill(legacyCodex, "mine");

    expect(await Effect.runPromise(syncAll(TARGETS, relStore, home, [], emptyConfig(), [["p1", project]]))).toEqual([]);
    expect(existsLstat(join(legacyCodex, "shared"))).toBe(false);
    expect(existsLstat(userCodex)).toBe(true);
  });

  it("never overwrites a user-owned folder or external symlink during syncDir", async () => {
    const tmp = tempDir();
    const store = join(tmp, "store");
    const target = join(tmp, "target");
    writeSkill(store, "alpha", "Store version");
    const userFolder = writeSkill(target, "alpha", "User version");
    const ext = writeSkill(tmp, "ext", "Ext");
    const extLink = join(target, "ext-link");
    linkDir(ext, extLink);

    await Effect.runPromise(syncDir(true, store, target, ["alpha"]));
    expect(readFileSync(join(userFolder, "SKILL.md"), "utf8")).toContain("User version");
    expect(isManagedCopy(userFolder, store)).toBe(false);
    expect(existsLstat(extLink)).toBe(true);

    // Symlinks inside a copied skill package are skipped.
    const pkg = writeSkill(store, "with-link");
    const secret = join(tmp, "secret.txt");
    writeFileSync(secret, "secret");
    try {
      symlinkSync(secret, join(pkg, "leak.txt"));
    } catch {
      // File symlinks on Windows without Developer Mode require privileges; skip the file-symlink check when unavailable.
    }
    await Effect.runPromise(syncDir(true, store, target, ["with-link"]));
    expect(existsLstat(join(target, "with-link", "leak.txt"))).toBe(false);
  });

  it("refuses invalid skill names in uninstall", async () => {
    const tmp = tempDir();
    const err = await Effect.runPromise(Effect.flip(uninstall(TARGETS, join(tmp, "store"), join(tmp, "home"), "../escape", [])));
    expect(err.message).toBe("invalid skill name");
  });
});
