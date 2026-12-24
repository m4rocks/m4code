/** Git awareness: repository root, current branch, linked worktrees. */
import { dirname } from "node:path";

import { Effect } from "effect";

import { isSameOrUnder, normalize, pathKey } from "../platform/paths.ts";
import { byPath } from "./order.ts";
import { discover, hasReferences, headName, isFolder, linkedWorktrees, openRepository, type Repo, resolveRef } from "./repository.ts";

export interface GitInfo {
  /** Working tree root that contains `.git`. */
  readonly root: string;
  readonly branch: string | null;
  /** Other working trees attached to the same repository (excluding `root`). */
  readonly worktrees: readonly string[];
  /** True when `root` is itself a linked worktree rather than the main checkout. */
  readonly isWorktree: boolean;
  /** The repository's main checkout; `root` unless that is a linked worktree. */
  readonly main: string;
  /** The branch checked out in each of `worktrees`. A worktree whose branch can't be read is left out. */
  readonly worktreeBranches: readonly (readonly [string, string])[];
  /** The repository has no commit yet, so a worktree has nothing to start from. */
  readonly unborn: boolean;
}

export function mainCheckout(git: GitInfo): string {
  return git.main === "" ? git.root : git.main;
}

/** The working tree (`root` or one of `worktrees`) that holds `cwd`. A worktree inside the main checkout, such as
 * Claude Code's `.claude/worktrees/<name>`, wins over the checkout around it. */
export function folderOf(git: GitInfo, cwd: string): string | null {
  let best: string | null = null;
  for (const folder of [git.root, ...git.worktrees]) {
    if (!isSameOrUnder(cwd, folder)) continue;
    if (best === null || Buffer.byteLength(pathKey(folder)) >= Buffer.byteLength(pathKey(best))) best = folder;
  }
  return best;
}

/** The branch checked out in a working tree from `folderOf`. */
export function branchIn(git: GitInfo, folder: string): string | null {
  if (pathKey(folder) === pathKey(git.root)) return git.branch;
  return git.worktreeBranches.find(([path]) => pathKey(path) === pathKey(folder))?.[1] ?? null;
}

/** The branch of the working tree that holds `cwd`. */
export function branchAt(git: GitInfo, cwd: string): string | null {
  const folder = folderOf(git, cwd);
  return folder === null ? git.branch : branchIn(git, folder);
}

export function isMain(git: GitInfo, folder: string): boolean {
  return pathKey(folder) === pathKey(mainCheckout(git));
}

/** The active checkout, primary project root and HEAD, without opening sibling worktrees. */
export function workspaceDetails(path: string): { checkout: string; project: string; branch: string | null } | null {
  const repo = discover(path);
  if (!repo?.workdir) return null;
  const checkout = normalize(repo.workdir);
  const main = repo.linked ? openRepository(repo.commonDir) : null;
  return { checkout, project: main?.workdir ? normalize(main.workdir) : checkout, branch: headName(repo) };
}

/** No commit yet: HEAD resolves to nothing and there is no reference at all, whatever the branch is called. */
const isEmpty = (repo: Repo): boolean => resolveRef(repo, "HEAD") === null && !hasReferences(repo);

/** Find the repository containing `path`, if any. */
export const detect = (path: string): Effect.Effect<GitInfo | null> =>
  Effect.suspend(() => {
    const repo = discover(path);
    if (!repo?.workdir) return Effect.succeed(null);
    const root = normalize(repo.workdir);
    const branch = headName(repo);

    // Worktrees are enumerated from the main repository.
    const mainRepo = (repo.linked ? openRepository(repo.commonDir) : null) ?? repo;
    const main = mainRepo.workdir ? normalize(mainRepo.workdir) : root;
    const all = [...(repo.linked ? [main] : []), ...linkedWorktrees(mainRepo).map(normalize)]
      .filter((folder) => pathKey(folder) !== pathKey(root))
      .sort(byPath);
    const worktrees = all.filter((folder, i) => i === 0 || byPath(folder, all[i - 1] as string) !== 0);
    const worktreeBranches = worktrees.flatMap((folder): [string, string][] => {
      const tree = openRepository(folder);
      const name = tree && headName(tree);
      return name ? [[folder, name]] : [];
    });
    const unborn = isEmpty(repo);
    return Effect.succeed({ root, branch, worktrees, isWorktree: repo.linked, main, worktreeBranches, unborn });
  });

/** The main checkout of the repository a worktree folder belongs to, while both still exist. */
export function mainCheckoutOf(folder: string): string | null {
  const repo = openRepository(folder);
  if (!repo) return null;
  const common = dirname(repo.commonDir);
  if (!isFolder(common)) return null;
  // libgit2 keeps git's forward slashes from the worktree's `.git` file on Windows.
  return process.platform === "win32" ? common.replaceAll("\\", "/") : common;
}
