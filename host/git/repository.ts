/**
 * What a repository says about itself in the small files under `.git`: where it is, what HEAD is, which worktrees it
 * has. Reading them costs no process, which matters because `detect` runs often.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface Repo {
  /** The repository's own folder under `.git`; a linked worktree has one inside the main one's. */
  readonly gitDir: string;
  /** Where refs, objects and config are: the main repository's folder. */
  readonly commonDir: string;
  /** Null for a bare repository. */
  readonly workdir: string | null;
  /** Whether this is a linked worktree. */
  readonly linked: boolean;
}

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The `[core]` settings of a repository's own config file, read and parsed once; a later line wins, as before. */
function coreSettings(commonDir: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  let core = false;
  for (const raw of (read(join(commonDir, "config")) ?? "").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      core = /^\[core\]/i.test(line);
      continue;
    }
    const at = line.indexOf("=");
    if (!core || at < 0) continue;
    const value = line.slice(at + 1).trim();
    found.set(
      line.slice(0, at).trim().toLowerCase(),
      value.startsWith('"') ? value.slice(1, value.indexOf('"', 1)).replaceAll("\\\\", "\\") : (value.split(/[#;]/)[0] as string).trim(),
    );
  }
  return found;
}

/** The repository whose folder is `gitDir`; `folder` holds the `.git` that led there, or is null. */
function fromGitDir(gitDir: string, folder: string | null): Repo | null {
  const head = read(join(gitDir, "HEAD"));
  // A reftable repository keeps a placeholder HEAD and its refs in a format these readers do not know.
  if (head === null || head.trim() === "ref: refs/heads/.invalid") return null;
  const common = read(join(gitDir, "commondir"));
  const commonDir = common === null ? gitDir : resolve(gitDir, common.trim());
  if (!isFolder(join(commonDir, "objects")) || !isFolder(join(commonDir, "refs"))) return null;
  const linked = common !== null;
  let workdir = folder;
  if (!linked) {
    const core = coreSettings(commonDir);
    const set = core.get("worktree") ?? null;
    if (core.get("bare")?.toLowerCase() === "true") workdir = null;
    else if (set !== null) workdir = resolve(gitDir, set);
    else if (workdir === null && basename(gitDir) === ".git") workdir = dirname(gitDir);
  } else if (workdir === null) {
    const link = read(join(gitDir, "gitdir"));
    workdir = link === null ? null : dirname(resolve(gitDir, link.trim()));
  }
  return { gitDir, commonDir, workdir, linked };
}

/** The repository at exactly `folder`: its working tree, or its git folder. */
export function openRepository(folder: string): Repo | null {
  const at = resolve(folder);
  const dotGit = join(at, ".git");
  if (isFolder(dotGit)) return fromGitDir(dotGit, at);
  const link = isFile(dotGit) ? read(dotGit) : null;
  if (link?.startsWith("gitdir: ")) return fromGitDir(resolve(at, link.slice("gitdir: ".length).trim()), at);
  return fromGitDir(at, null);
}

/** The repository that holds `path`, searching upwards from it. */
export function discover(path: string): Repo | null {
  let at = resolve(path);
  try {
    if (process.platform !== "win32") at = realpathSync(at);
    if (!statSync(at).isDirectory()) at = dirname(at);
  } catch {
    return null;
  }
  for (;;) {
    const repo = openRepository(at);
    if (repo) return repo;
    const parent = dirname(at);
    if (parent === at) return null;
    at = parent;
  }
}

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The commit a ref names, following symbolic refs; null when there is no such ref. */
export function resolveRef(repo: Repo, name: string, depth = 0): string | null {
  const own = name === "HEAD" || name.startsWith("refs/bisect/") || name.startsWith("refs/worktree/");
  const loose = read(join(own ? repo.gitDir : repo.commonDir, name))?.trim();
  if (loose !== undefined) {
    if (loose.startsWith("ref: ")) return depth < 5 ? resolveRef(repo, loose.slice("ref: ".length), depth + 1) : null;
    return OID.test(loose) ? loose : null;
  }
  for (const line of (read(join(repo.commonDir, "packed-refs")) ?? "").split("\n")) {
    const space = line.indexOf(" ");
    if (line.slice(space + 1).trimEnd() === name && OID.test(line.slice(0, space))) return line.slice(0, space);
  }
  return null;
}

/** The ref HEAD points at, or null when it is detached. */
export function headTarget(repo: Repo): string | null {
  const head = read(join(repo.gitDir, "HEAD"))?.trim();
  return head?.startsWith("ref: ") ? head.slice("ref: ".length) : null;
}

/** What HEAD of a repository is called: the branch, or "detached <commit>". */
export function headName(repo: Repo): string | null {
  const target = headTarget(repo);
  const oid = resolveRef(repo, "HEAD");
  if (oid === null) {
    // Fresh repository without commits: HEAD is symbolic but unborn.
    return target === null ? null : target.replace(/^(?:refs\/heads\/)+/, "");
  }
  return target?.startsWith("refs/heads/") ? target.slice("refs/heads/".length) : `detached ${oid.slice(0, 7)}`;
}

export function localBranchExists(repo: Repo, name: string): boolean {
  return resolveRef(repo, `refs/heads/${name}`) !== null;
}

function holdsFile(folder: string): boolean {
  try {
    return readdirSync(folder, { withFileTypes: true }).some((entry) =>
      entry.isDirectory() ? holdsFile(join(folder, entry.name)) : true,
    );
  } catch {
    return false;
  }
}

export function hasReferences(repo: Repo): boolean {
  if (holdsFile(join(repo.commonDir, "refs"))) return true;
  return (read(join(repo.commonDir, "packed-refs")) ?? "").split("\n").some((line) => OID.test(line.split(" ")[0] as string));
}

/** The folders of the repository's linked worktrees, also ones whose folder is gone and not yet pruned. */
export function linkedWorktrees(repo: Repo): string[] {
  const admin = join(repo.commonDir, "worktrees");
  let names: string[];
  try {
    names = readdirSync(admin);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const at = join(admin, name);
    const link = read(join(at, "gitdir"));
    if (link === null || !isFile(join(at, "commondir")) || !isFile(join(at, "HEAD"))) return [];
    return [dirname(resolve(at, link.trim()))];
  });
}
