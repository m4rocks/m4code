/**
 * Managed `SKILL.md` packages: canonical storage inside m4code's data folder, global and per-project toggles, and
 * symlink/copy syncing into each active harness's expected skills folder.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { Effect } from "effect";

import type { Harness } from "@/protocol/Harness";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { writeAtomic } from "../datadir.ts";
import { canonical } from "../files/access.ts";
import { linkDir, removeDirLink } from "../platform/links.ts";
import { isSameOrUnder, pathKey } from "../platform/paths.ts";
import { type Agent, agentChoice, type CustomSubagents, type InstalledSkill, type SkillsConfig } from "../store/settings.ts";

/** A skill entry listed on `skills.sh` or discovered in a GitHub repository. */
export interface CatalogEntry {
  readonly source: string;
  readonly skillId: string;
  readonly name: string;
  readonly installs: number;
  readonly isOfficial: boolean;
}

/** Folder name used on disk: prefers `name` if safe, else `skillId`. */
export function folderName(entry: CatalogEntry): string | null {
  for (const candidate of [entry.name, entry.skillId]) {
    if (validSkillName(candidate)) return candidate;
  }
  return null;
}

/** The catalog entry that installs this skill again, so updating reuses the install path and lands in the same folder. */
export function catalogEntryOf(skill: InstalledSkill): CatalogEntry {
  return {
    source: skill.source,
    skillId: skill.skill_id,
    name: skill.name,
    installs: 0,
    isOfficial: false,
  };
}

/** A skill the project's repository ships itself, such as `.claude/skills/<name>/SKILL.md`. m4code only lists these. */
export interface RepoSkill {
  readonly name: string;
  readonly description: string;
  /** Skills folder relative to the project root, such as `.claude/skills`. */
  readonly folder: string;
}

export type CatalogStatus =
  | { readonly kind: "available" }
  | { readonly kind: "installed" }
  | { readonly kind: "nameInUse"; readonly owner: string };

/** The subset of a harness adapter needed to discover and sync skill folders. */
export interface SkillTarget {
  readonly harness: Harness;
  readonly name: string;
  readonly configRoot: (home: string) => string;
  readonly globalSkills: (home: string) => string;
  readonly projectSkills: string;
  readonly copiesSkills: boolean;
}

function asciiLower(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : text[i]!;
  }
  return out;
}

export function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}

export function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function catalogStatus(installed: readonly InstalledSkill[], entry: CatalogEntry): CatalogStatus {
  if (installed.some((skill) => eqIgnoreAsciiCase(skill.source, entry.source) && skill.skill_id === entry.skillId)) {
    return { kind: "installed" };
  }
  const folder = folderName(entry);
  if (folder !== null) {
    const owner = installed.find((skill) => eqIgnoreAsciiCase(skill.name, folder));
    if (owner !== undefined) return { kind: "nameInUse", owner: owner.source };
  }
  return { kind: "available" };
}

export const configCatalogStatus = (config: SkillsConfig, entry: CatalogEntry): CatalogStatus =>
  catalogStatus(config.installed, entry);

export const isInstalled = (config: SkillsConfig, name: string): boolean =>
  config.installed.some((skill) => skill.name === name);

export const isGlobal = (config: SkillsConfig, name: string): boolean =>
  config.global_enabled.includes(name);

export const isProject = (config: SkillsConfig, projectId: string, name: string): boolean =>
  Object.hasOwn(config.project_enabled, projectId) && config.project_enabled[projectId]!.includes(name);

function setFlag(list: string[], name: string, on: boolean): void {
  if (on) {
    if (!list.includes(name)) {
      list.push(name);
      list.sort(compareLex);
    }
  } else {
    let write = 0;
    for (let read = 0; read < list.length; read++) {
      if (list[read] !== name) list[write++] = list[read]!;
    }
    list.length = write;
  }
}

/** Insert or update an installed skill record, sorted alphabetically by name. */
export function upsertSkill(config: SkillsConfig, skill: InstalledSkill): void {
  const index = config.installed.findIndex((existing) => existing.name === skill.name);
  if (index >= 0) {
    config.installed[index] = skill;
  } else {
    config.installed.push(skill);
    config.installed.sort((a, b) => compareLex(a.name, b.name));
  }
}

export function setGlobalSkill(config: SkillsConfig, name: string, on: boolean): void {
  setFlag(config.global_enabled, name, on);
}

export function setProjectSkill(config: SkillsConfig, projectId: string, name: string, on: boolean): void {
  const list = Object.hasOwn(config.project_enabled, projectId) ? config.project_enabled[projectId]! : [];
  setFlag(list, name, on);
  if (list.length === 0) {
    delete config.project_enabled[projectId];
    return;
  }
  if (!Object.hasOwn(config.project_enabled, projectId)) {
    const entries = [...Object.entries(config.project_enabled), [projectId, list] as const].sort(([a], [b]) => compareLex(a, b));
    config.project_enabled = Object.fromEntries(entries);
  }
}

/** Remove an installed skill and every global or per-project toggle referencing it. */
export function removeSkill(config: SkillsConfig, name: string): boolean {
  const before = config.installed.length;
  config.installed = config.installed.filter((skill) => skill.name !== name);
  config.global_enabled = config.global_enabled.filter((entry) => entry !== name);
  for (const [projectId, list] of Object.entries(config.project_enabled)) {
    const kept = list.filter((entry) => entry !== name);
    if (kept.length === 0) delete config.project_enabled[projectId];
    else config.project_enabled[projectId] = kept;
  }
  return config.installed.length !== before;
}

const VALID_SKILL_CHARS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VALID_REPO_CHARS = /^[A-Za-z0-9._-]+$/;

/** Safe skill folder name: non-empty, ASCII alphanumeric plus `-`, `_`, `.`, starting with alphanumeric, no `..`. */
export function validSkillName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && !name.includes("..") && VALID_SKILL_CHARS.test(name);
}

/** Safe GitHub `owner/repo` string. */
export function validSource(source: string): boolean {
  const slash = source.indexOf("/");
  if (slash < 0) return false;
  const owner = source.slice(0, slash);
  const repo = source.slice(slash + 1);
  return !repo.includes("/") && validRepoSegment(owner) && validRepoSegment(repo);
}

function validRepoSegment(part: string): boolean {
  return (
    part.length > 0 &&
    part.length <= 100 &&
    part !== "." &&
    part !== ".." &&
    !part.includes("..") &&
    VALID_REPO_CHARS.test(part)
  );
}

const BLOCK_SCALARS = new Set([">", ">-", ">+", "|", "|-", "|+"]);

function unquoteYaml(raw: string): string {
  for (const quote of ['"', "'"]) {
    if (raw.length >= 2 && raw.startsWith(quote) && raw.endsWith(quote)) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

/**
 * Extract `[name, description]` from a `SKILL.md`'s leading YAML frontmatter block (`--- ... ---`).
 * Handles single-line values (quoted or unquoted) and folded/literal multiline blocks (`>`, `>-`, `|`, `|-`).
 */
export function parseFrontmatter(markdown: string): readonly [name: string | null, description: string | null] {
  const text = markdown.startsWith("\ufeff") ? markdown.slice(1) : markdown;
  const rawLines = (text.endsWith("\r\n") ? text.slice(0, -2) : text.endsWith("\n") ? text.slice(0, -1) : text).split(/\r?\n/);
  if (rawLines.length === 0 || rawLines[0]!.trim() !== "---") return [null, null];
  const restLines = rawLines.slice(1);
  const end = restLines.findIndex((line) => {
    const trimmed = line.trim();
    return trimmed === "---" || trimmed === "...";
  });
  if (end < 0) return [null, null];
  const frontmatter = restLines.slice(0, end);

  let name: string | null = null;
  let description: string | null = null;
  let i = 0;
  while (i < frontmatter.length) {
    const line = frontmatter[i++]!;
    if (/^\s/.test(line) || line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    let parsed: string;
    if (BLOCK_SCALARS.has(val)) {
      const parts: string[] = [];
      while (i < frontmatter.length && (frontmatter[i] === "" || /^\s/.test(frontmatter[i]!))) {
        const trimmed = frontmatter[i]!.trim();
        if (trimmed !== "") parts.push(trimmed);
        i++;
      }
      parsed = parts.join(" ");
    } else {
      parsed = unquoteYaml(val);
    }
    if (parsed === "") continue;
    if (key === "name") name = parsed;
    else if (key === "description") description = parsed;
  }
  return [name, description];
}

function asAgent(harness: Harness): Agent | null {
  return harness === "claude" ? null : harness;
}

/**
 * Harnesses that should receive synced skills: every harness enabled in Settings -> Harnesses, any harness turned on
 * as a subagent, any harness explicitly requested, and any harness whose config folder already exists on disk.
 */
export function activeHarnesses(
  targets: readonly SkillTarget[],
  enabled: readonly Harness[],
  defaultHarness: Harness,
  subagents: CustomSubagents,
  home: string,
  extra: Harness | null,
): Harness[] {
  return targets
    .filter((target) => {
      const agent = asAgent(target.harness);
      return (
        enabled.includes(target.harness) ||
        target.harness === defaultHarness ||
        extra === target.harness ||
        (agent !== null && agentChoice(subagents, agent).on) ||
        existsSync(target.configRoot(home))
      );
    })
    .map((target) => target.harness);
}

/**
 * Marker file placed inside m4code-managed copied skill directories (used for harnesses whose discovery skips
 * symlinks/junctions, such as Antigravity). Stores the canonical `storeRoot` path so user-owned folders are never
 * mistaken for m4code-managed copies.
 */
const MANAGED_COPY_MARKER = ".m4code-skill-managed";

/** Sibling m4code app folder names under the shared vendor directory (`m4rocks/`) so dev and release builds recognize each other. */
const SIBLING_APP_DIRS = ["m4code", "m4code Dev"] as const;
const UNIX_SIBLING_APP_DIRS = ["m4code", "m4code-Dev", "m4code-dev"] as const;

/** Candidate canonical `skills/` roots owned by m4code: `storeRoot` itself, plus sibling dev/release roots. */
function managedStoreRoots(storeRoot: string): string[] {
  const roots = [storeRoot];
  const dataDir = dirname(storeRoot);
  if (basename(storeRoot) === "skills" && dataDir !== storeRoot && basename(dataDir) === "data") {
    const appDir = dirname(dataDir);
    const appName = basename(appDir);
    const vendorDir = dirname(appDir);
    if (appDir !== dataDir && vendorDir !== appDir && (SIBLING_APP_DIRS as readonly string[]).includes(appName)) {
      for (const sibling of SIBLING_APP_DIRS) {
        if (sibling !== appName) roots.push(join(vendorDir, sibling, "data", "skills"));
      }
    }
  }
  // macOS and Linux ProjectDirs layouts do not include the Windows `data` suffix.
  const appDir = dirname(storeRoot);
  const appName = basename(appDir);
  const parent = dirname(appDir);
  if (appDir !== storeRoot && parent !== appDir && (UNIX_SIBLING_APP_DIRS as readonly string[]).includes(appName)) {
    for (const sibling of UNIX_SIBLING_APP_DIRS) {
      roots.push(join(parent, sibling, "skills"));
    }
  }
  return roots;
}

function sameOnDisk(path: string, root: string, same: (a: string, b: string) => boolean): boolean {
  const realPath = canonical(path);
  const realRoot = canonical(root);
  return realPath !== null && realRoot !== null && same(realPath, realRoot);
}

/**
 * Whether `link` is a symlink/junction created by m4code (including sibling dev/release builds) that points inside
 * `storeRoot`. Also matches dangling links whose target path lies under a managed store root.
 */
export function isManagedLink(link: string, storeRoot: string): boolean {
  let meta;
  try {
    meta = lstatSync(link);
  } catch {
    return false;
  }
  if (!meta.isSymbolicLink()) return false;
  let target: string;
  try {
    target = readlinkSync(link);
  } catch {
    return false;
  }
  const resolved = isAbsolute(target) ? target : join(dirname(link), target);
  return managedStoreRoots(storeRoot).some((root) => isSameOrUnder(resolved, root) || sameOnDisk(resolved, root, isSameOrUnder));
}

/** Whether `dir` is a real directory copied and managed by m4code (including sibling dev/release builds). */
export function isManagedCopy(dir: string, storeRoot: string): boolean {
  let meta;
  try {
    meta = lstatSync(dir);
  } catch {
    return false;
  }
  if (!meta.isDirectory()) return false;
  let recorded: string;
  try {
    recorded = readFileSync(join(dir, MANAGED_COPY_MARKER), "utf8").trim();
  } catch {
    return false;
  }
  return managedStoreRoots(storeRoot).some(
    (root) =>
      (isSameOrUnder(recorded, root) && isSameOrUnder(root, recorded)) ||
      sameOnDisk(recorded, root, (a, b) => pathKey(a) === pathKey(b)),
  );
}

export const isManagedEntry = (path: string, storeRoot: string): boolean =>
  isManagedLink(path, storeRoot) || isManagedCopy(path, storeRoot);

function isPackage(dir: string): boolean {
  try {
    return statSync(join(dir, "SKILL.md")).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function existsEntry(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function linkPointsTo(link: string, expectedTarget: string): boolean {
  try {
    const actual = readlinkSync(link);
    return process.platform === "win32" ? pathKey(actual) === pathKey(resolve(expectedTarget)) : actual === expectedTarget;
  } catch {
    return false;
  }
}

async function copyDirRecursive(src: string, dst: string): Promise<void> {
  await mkdir(dst, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === MANAGED_COPY_MARKER) continue;
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(from, to);
    } else if (entry.isFile()) {
      await copyFile(from, to);
    }
  }
}

async function writeManagedCopy(src: string, dst: string, storeRoot: string): Promise<void> {
  if (existsEntry(dst)) await rm(dst, { recursive: true, force: true });
  await copyDirRecursive(src, dst);
  await writeFile(join(dst, MANAGED_COPY_MARKER), storeRoot, "utf8");
}

/**
 * Bring `targetDir` in line with `wanted`, the names of the packages it takes from `sourceRoot`. `tidy` sees every
 * entry already there, with the package it should come from while that is wanted, and removes what no longer belongs;
 * `place` puts one package at its path unless something is there that must stay. Fails with the last error.
 */
const reconcile = (
  sourceRoot: string,
  targetDir: string,
  wanted: readonly string[],
  tidy: (entryPath: string, source: string | null) => Promise<void>,
  place: (source: string, entryPath: string) => Promise<void>,
): Effect.Effect<void, Failure> =>
  Effect.tryPromise({
    try: async (): Promise<Error | null> => {
      let lastError: Error | null = null;
      const note = async (step: () => Promise<void>) => {
        try {
          await step();
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(messageOf(error));
        }
      };
      if (isDirectory(targetDir)) {
        const entries = await readdir(targetDir, { withFileTypes: true });
        for (const entry of entries) {
          const source = wanted.includes(entry.name) ? join(sourceRoot, entry.name) : null;
          await note(() => tidy(join(targetDir, entry.name), source));
        }
      }
      for (const name of wanted) {
        if (!validSkillName(name)) continue;
        const source = join(sourceRoot, name);
        if (isPackage(source)) {
          await note(async () => {
            await mkdir(targetDir, { recursive: true });
            await place(source, join(targetDir, name));
          });
        }
      }
      return lastError;
    },
    catch: (error) => failure(messageOf(error), error),
  }).pipe(Effect.flatMap((err) => (err === null ? Effect.void : Effect.fail(failure(err.message, err)))));

/**
 * Make the entries m4code manages in `targetDir` match `enabled` exactly: links into `storeRoot`, or real copies
 * for a harness whose skill scan skips links (`copiesSkills`). An entry of the other kind is replaced. User-owned
 * folders, and links pointing outside `storeRoot`, are never touched.
 */
export const syncDir = (
  copies: boolean,
  storeRoot: string,
  targetDir: string,
  enabled: readonly string[],
): Effect.Effect<void, Failure> =>
  reconcile(
    storeRoot,
    targetDir,
    enabled,
    async (entryPath, source) => {
      if (isManagedLink(entryPath, storeRoot)) {
        const keep = !copies && source !== null && linkPointsTo(entryPath, source) && isPackage(entryPath);
        if (!keep) removeDirLink(entryPath);
      } else if (isManagedCopy(entryPath, storeRoot)) {
        const keep = copies && source !== null && isPackage(source);
        if (!keep) await rm(entryPath, { recursive: true, force: true });
      }
    },
    async (source, entryPath) => {
      const taken = existsEntry(entryPath);
      if (!copies) {
        if (!taken) linkDir(source, entryPath);
      } else if (!taken || isManagedCopy(entryPath, storeRoot)) {
        await writeManagedCopy(source, entryPath, storeRoot);
      }
    },
  );

/** Track shared `.agents/skills` symlinks that m4code itself created so we never prune repo-owned symlinks. */
const sharedLinksManifest = (storeRoot: string): string => join(storeRoot, ".shared-links.json");

function loadSharedLinks(storeRoot: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(sharedLinksManifest(storeRoot), "utf8"));
    if (Array.isArray(parsed) && parsed.every((item): item is string => typeof item === "string")) {
      return new Set(parsed);
    }
  } catch {
    // Missing or unreadable manifest starts empty.
  }
  return new Set();
}

function saveSharedLinks(storeRoot: string, links: ReadonlySet<string>): void {
  const sorted = [...links].sort(compareLex);
  try {
    writeAtomic(sharedLinksManifest(storeRoot), JSON.stringify(sorted));
  } catch {
    // Best-effort manifest write matches Rust.
  }
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

const syncSharedDir = (
  sharedRoot: string,
  targetDir: string,
  wanted: readonly string[],
  managed: Set<string>,
): Effect.Effect<void, Failure> =>
  reconcile(
    sharedRoot,
    targetDir,
    wanted,
    async (entryPath, source) => {
      if (managed.has(entryPath) && !(source !== null && isPackage(source))) {
        removeDirLink(entryPath);
        managed.delete(entryPath);
      }
    },
    async (source, entryPath) => {
      if (!existsEntry(entryPath)) {
        linkDir(source, entryPath);
        managed.add(entryPath);
      }
    },
  );

/**
 * Sync global and per-project skills into every active harness (and prune stale m4code links from inactive ones).
 * Repo skills placed in the shared `.agents/skills` folder are also projected into other active harnesses' project
 * skill folders so every model sees the same project skills without duplicating files or pruning repo-owned symlinks.
 * Returns human-readable error strings for any directories that failed to sync.
 */
export const syncAll = (
  targets: readonly SkillTarget[],
  storeRoot: string,
  home: string,
  active: readonly Harness[],
  config: SkillsConfig,
  projects: readonly (readonly [id: string, path: string])[],
): Effect.Effect<string[]> =>
  Effect.gen(function* () {
    const errors: string[] = [];
    const record = (prefix: string, step: Effect.Effect<void, Failure>) =>
      step.pipe(Effect.catch((error) => Effect.sync(() => void errors.push(`${prefix}: ${error.message}`))));

    for (const target of targets) {
      const dir = target.globalSkills(home);
      const wanted = active.includes(target.harness) ? config.global_enabled : [];
      yield* record(`${target.name} global skills`, syncDir(target.copiesSkills, storeRoot, dir, wanted));
    }
    yield* record("Codex legacy global skills", syncDir(false, storeRoot, join(home, ".codex", "skills"), []));

    const managedShared = loadSharedLinks(storeRoot);
    const initialShared = new Set(managedShared);

    for (const [projectId, projectPath] of projects) {
      if (!isDirectory(projectPath)) continue;
      yield* record(`Codex legacy skills in ${projectPath}`, syncDir(false, storeRoot, join(projectPath, ".codex", "skills"), []));

      const projectWanted = Object.hasOwn(config.project_enabled, projectId) ? config.project_enabled[projectId]! : [];
      const sharedRoot = join(projectPath, ".agents", "skills");
      const sharedRepoSkills = yield* Effect.promise(async () => {
        try {
          const entries = await readdir(sharedRoot, { withFileTypes: true });
          return entries
            .map((entry) => entry.name)
            .filter((name) => {
              const entryPath = join(sharedRoot, name);
              return !isManagedEntry(entryPath, storeRoot) && isPackage(entryPath) && validSkillName(name);
            });
        } catch {
          return [] as string[];
        }
      });

      const synced = new Set<string>();
      for (const target of targets) {
        const dir = join(projectPath, target.projectSkills);
        const dirKey = pathKey(dir);
        if (synced.has(dirKey)) continue;
        synced.add(dirKey);

        const sharing = targets.filter((other) => pathKey(join(projectPath, other.projectSkills)) === dirKey);
        const enabled = sharing.some((other) => active.includes(other.harness));
        const writer = sharing.find((other) => active.includes(other.harness) && other.copiesSkills) ?? target;
        const wanted = enabled ? projectWanted : [];
        yield* record(`${target.name} skills in ${projectPath}`, syncDir(writer.copiesSkills, storeRoot, dir, wanted));

        if (dirKey !== pathKey(sharedRoot)) {
          const sharedWanted = enabled ? sharedRepoSkills : [];
          yield* record(
            `${target.name} shared repo skills in ${projectPath}`,
            syncSharedDir(sharedRoot, dir, sharedWanted, managedShared),
          );
        }
      }
    }

    if (!sameStringSet(managedShared, initialShared)) {
      saveSharedLinks(storeRoot, managedShared);
    }
    return errors;
  });

/**
 * Skills the repository at `project` ships in any harness's project skills folder. m4code's own symlinks/copies from
 * `storeRoot` or `.agents/skills` are left out so each skill appears once.
 */
export const repoSkills = (targets: readonly SkillTarget[], storeRoot: string, project: string): Effect.Effect<RepoSkill[]> =>
  Effect.promise(async () => {
    const sharedRoot = join(project, ".agents", "skills");
    const sharedKey = pathKey(sharedRoot);
    const dirs: string[] = [sharedRoot];
    const dirKeys = new Set<string>([sharedKey]);
    for (const target of targets) {
      const dir = join(project, target.projectSkills);
      const key = pathKey(dir);
      if (!dirKeys.has(key)) {
        dirKeys.add(key);
        dirs.push(dir);
      }
    }

    const found: RepoSkill[] = [];
    const seen = new Set<string>();
    for (const dir of dirs) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const folder = relative(project, dir) || dir;
      const isShared = pathKey(dir) === sharedKey;
      for (const entry of entries) {
        const entryPath = join(dir, entry.name);
        if (isManagedEntry(entryPath, storeRoot) || (!isShared && isManagedLink(entryPath, sharedRoot))) {
          continue;
        }
        let skillMd: string;
        try {
          skillMd = readFileSync(join(entryPath, "SKILL.md"), "utf8");
        } catch {
          continue;
        }
        if (seen.has(entry.name)) continue;
        seen.add(entry.name);
        const [, description] = parseFrontmatter(skillMd);
        found.push({ name: entry.name, description: description ?? "", folder });
      }
    }
    found.sort((a, b) => compareLex(a.name, b.name) || compareLex(a.folder, b.folder));
    return found;
  });

/** Remove every m4code-managed link or copy for `name` (globally and in `projects`) and delete its folder in `storeRoot`. */
export const uninstall = (
  targets: readonly SkillTarget[],
  storeRoot: string,
  home: string,
  name: string,
  projects: readonly string[],
): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    if (!validSkillName(name)) return yield* failure("invalid skill name");
    yield* Effect.tryPromise({
      try: async () => {
        for (const target of targets) {
          const dirs = [...projects.map((project) => join(project, target.projectSkills)), target.globalSkills(home)];
          for (const dir of dirs) {
            const entry = join(dir, name);
            if (isManagedLink(entry, storeRoot)) {
              try {
                removeDirLink(entry);
              } catch {
                // Ignore best-effort link cleanup errors, matching Rust.
              }
            } else if (isManagedCopy(entry, storeRoot)) {
              await rm(entry, { recursive: true, force: true }).catch(() => undefined);
            }
          }
        }
        const dir = join(storeRoot, name);
        if (existsEntry(dir)) {
          await rm(dir, { recursive: true });
        }
      },
      catch: (error) => failure(messageOf(error), error),
    });
  });
