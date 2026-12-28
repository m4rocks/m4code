/**
 * Sessions in git worktrees. m4code makes a worktree with `git worktree add` in its own data folder, outside the
 * repository, so `git status` never lists it; a session moves into one by resuming there. This file holds the names,
 * the folders, and making, finding and removing worktrees.
 *
 * `store` is the folder all of m4code's worktrees are in, from `worktreeStore`.
 */
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { Clock, Effect } from "effect";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { safeFileStem } from "../datadir.ts";
import { disk } from "../platform/disk.ts";
import { pathKey } from "../platform/paths.ts";
import { processRunning } from "../platform/process.ts";
import { hasOrigin, originDefaultBranch } from "./commit.ts";
import { git, gitMaybe, gitSucceeds } from "./exec.ts";
import { folderOf, type GitInfo, isMain, mainCheckout, mainCheckoutOf } from "./info.ts";
import { byBytes } from "./order.ts";
import { isFile, localBranchExists, openRepository } from "./repository.ts";
import { checkName } from "./worktree-names.ts";

/** Marker file placed inside git's per-worktree admin dir (`<common>/worktrees/<id>/m4code-created`) when m4code
 * creates a worktree. Git removes the admin dir on `worktree remove` / `prune`, so provenance cleans itself up. */
const CREATED_MARKER = "m4code-created";

/** What a new worktree's branch starts from: origin's default branch, fetched first (the current commit when there is
 * no origin), or the commit the main checkout is on now. */
export type Base = "main" | "current";

/** Git lists a worktree under its real path, and folders are matched by path: a data folder reached through a link
 * (macOS temp folders, a moved home) must be spelled the way git spells it. */
export function worktreeStore(dataDir: string): string {
  let data = dataDir;
  try {
    data = realpathSync.native(dataDir);
  } catch {
    // Not made yet.
  }
  return join(data, "worktrees");
}

/** Where the worktrees of one repository go: its name, so a person can tell the folders apart, and a hash of its path,
 * so two repositories with the same name don't share a folder. */
function repoFolder(store: string, main: string): string {
  const name = basename(main) === "" ? "repo" : safeFileStem(basename(main));
  // The low half of 64-bit FNV-1a, which is fixed by definition, so a repository keeps its folder across versions.
  let hash = 0x84222325;
  for (const byte of Buffer.from(pathKey(main))) hash = Math.imul(hash ^ byte, 0x1b3) >>> 0;
  return join(store, `${name}-${hash.toString(16).padStart(8, "0")}`);
}

export function folder(store: string, main: string, name: string): string {
  return join(repoFolder(store, main), name);
}

/** The main checkout a new worktree would branch from, failing with why there is none. */
export const source = (info: GitInfo | null): Effect.Effect<string, Failure> => {
  if (info === null) return Effect.fail(failure("is not a git repository"));
  if (info.unborn) return Effect.fail(failure("has no commits yet"));
  return Effect.succeed(mainCheckout(info));
};

/** What the top-bar pill calls the working tree that holds `cwd`: its folder name, or "main checkout". */
export function label(info: GitInfo, cwd: string): string | null {
  const found = folderOf(info, cwd);
  if (found === null) return null;
  return isMain(info, found) ? "main checkout" : basename(found) || null;
}

/** The repository's working trees as the top-bar menu lists them: the main checkout first, then the others by name. */
export function folders(info: GitInfo): string[] {
  const main = mainCheckout(info);
  const others = [info.root, ...info.worktrees].filter((tree) => pathKey(tree) !== pathKey(main));
  return [main, ...others.sort((a, b) => byBytes(pathKey(a), pathKey(b)))];
}

/** Whether `tree` lives in m4code's own data-folder store for `main`. */
export function inStore(store: string, main: string, tree: string): boolean {
  return dirname(tree) !== tree && pathKey(dirname(tree)) === pathKey(repoFolder(store, main));
}

/** Whether m4code created `tree` (either marked in its git admin dir or stored in m4code's data folder). Used to gate
 * automatic merged-branch deletion and end-of-session removal prompts. */
export function createdByM4code(store: string, main: string, tree: string): boolean {
  if (pathKey(tree) === pathKey(main)) return false;
  if (inStore(store, main, tree)) return true;
  const repo = openRepository(tree);
  return repo !== null && repo.linked && isFile(join(repo.gitDir, CREATED_MARKER));
}

/** A worktree folder in m4code's data folder, found by looking at the disk. */
export interface Stored {
  readonly folder: string;
  /** The repository's main checkout; null when it is gone, was moved, or git no longer lists this folder. */
  readonly mainCheckout: string | null;
}

async function subfolders(parent: string): Promise<string[]> {
  const names = await readdir(parent).catch(() => []);
  const found = await Promise.all(
    names.map(async (name) => {
      const path = join(parent, name);
      return (await stat(path).then((meta) => meta.isDirectory(), () => false)) ? path : null;
    }),
  );
  return found.filter((path) => path !== null);
}

/** Every worktree folder in m4code's data folder, by path. */
export const stored = (store: string): Effect.Effect<readonly Stored[]> =>
  Effect.promise(async () => {
    const trees = (await Promise.all((await subfolders(store)).map(subfolders))).flat();
    return trees
      .map((tree) => {
        const main = mainCheckoutOf(tree);
        return { folder: tree, mainCheckout: main !== null && inStore(store, main, tree) ? main : null };
      })
      .sort((a, b) => byBytes(pathKey(a.folder), pathKey(b.folder)));
  });

/** Delete a folder from m4code's data folder that git no longer lists, which `remove` cannot handle. */
export const deleteUnlisted = (store: string, tree: string): Effect.Effect<string, Failure> =>
  Effect.suspend(() => {
    // `dirname` takes `..` for a name, so `<store>/<repository>/..` would pass for a worktree and delete the store.
    const climbs = tree.split(process.platform === "win32" ? /[\\/]/ : "/").includes("..");
    const listed = pathKey(dirname(dirname(tree))) === pathKey(store);
    if (climbs || !listed) {
      return Effect.fail(failure(`${tree} is not in m4code's worktrees folder, so m4code leaves it alone.`));
    }
    const name = basename(tree);
    return Effect.tryPromise({
      try: async () => {
        await stat(tree);
        await disk.promises.rm(tree, { recursive: true, force: true });
        return `Deleted the folder ${name}.`;
      },
      catch: (error) => failure(`Could not delete ${name}: ${messageOf(error)}`, error),
    });
  });

/** What removing a worktree throws away: changed or new files, which git refuses to delete without `--force`, and
 * commits that no remote branch has. */
export interface Leftovers {
  readonly files: number;
  readonly unpushed: number;
}

function branchExists(main: string, name: string): boolean {
  const repo = openRepository(main);
  return repo !== null && localBranchExists(repo, name);
}

/** A typed name that names an existing worktree folder switches into it; one that only an existing branch has is
 * refused, so every branch in m4code's worktrees folder is one m4code made and removal may delete it once merged. */
export function checkUnused(store: string, main: string, name: string): string | null {
  if (existsSync(folder(store, main, name)) || !branchExists(main, name)) return null;
  return `A branch called ${name} already exists. Pick another name.`;
}

/** Where a name given by the model leads. `new` when the folder does not exist yet; switching makes it. */
export interface Target {
  readonly folder: string;
  readonly new: boolean;
}

/** What `wanted` names, seen from a session in `cwd`: `main`, a working tree of the repository by its folder name, or a
 * new name. Switching to the tree the session is in is an error: it would only restart the process. */
export const resolveTarget = (store: string, info: GitInfo, cwd: string, wanted: string): Effect.Effect<Target, Failure> =>
  Effect.gen(function* () {
    const name = wanted.trim();
    const listed = folders(info);
    const existing = name.toLowerCase() === "main" ? listed[0] : listed.slice(1).find((tree) => basename(tree) === name);
    let target: Target;
    if (existing !== undefined) {
      target = { folder: existing, new: false };
    } else {
      const refused = checkName(name);
      if (refused !== null) return yield* failure(refused);
      const main = yield* source(info).pipe(
        Effect.mapError((why) => failure(`A new worktree can't be made: the project ${why.message}.`)),
      );
      const taken = checkUnused(store, main, name);
      if (taken !== null) return yield* failure(taken);
      target = { folder: folder(store, main, name), new: true };
    }
    const here = folderOf(info, cwd);
    if (here !== null && pathKey(here) === pathKey(target.folder)) return yield* failure("This session is already in that worktree.");
    return target;
  });

/** For `generateName`: the folder or a local branch of that name exists. */
export function nameTaken(store: string, main: string): (name: string) => boolean {
  const repo = openRepository(main);
  return (name) => existsSync(folder(store, main, name)) || (repo !== null && localBranchExists(repo, name));
}

/** Make the worktree `tree` on a new branch named like the folder, started from `base`. Fetches from origin for
 * `"main"`. */
export const add = (main: string, tree: string, base: Base): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const name = basename(tree);
    if (name === "") return yield* failure("the worktree has no name");
    let start = "HEAD";
    if (base === "main" && (yield* hasOrigin(main))) {
      yield* git(main, ["fetch", "origin"]);
      start = yield* originDefaultBranch(main);
    }
    yield* git(main, ["worktree", "add", "--no-track", "-b", name, "--", tree, start]);
    const repo = openRepository(tree);
    if (repo?.linked) {
      try {
        writeFileSync(join(repo.gitDir, CREATED_MARKER), "");
      } catch {
        // Its place in the store still says who made it.
      }
    }
  });

const lines = (text: string) => text.split("\n").map((line) => line.replace(/\r$/, ""));

const status = (tree: string, extra: readonly string[] = []) => git(tree, ["--no-optional-locks", "status", "--porcelain", ...extra]);

/** Changed and new files in a working tree, not counting anything under `.claude/`, which Claude Code keeps its own
 * files in. Takes no `index.lock`. */
export const uncommitted = (tree: string): Effect.Effect<number, Failure> =>
  Effect.map(status(tree), (out) =>
    lines(out).filter((line) => line.length > 3 && !line.slice(3).replace(/^"+/, "").startsWith(".claude/")).length,
  );

/** Whether removing `tree` would lose nothing: no changed or new files (outside `.claude/`), and either `pullMerged`
 * or every commit on it is on the default branch, at origin or in the main checkout. */
export const merged = (main: string, tree: string, pullMerged: boolean): Effect.Effect<boolean, Failure> =>
  Effect.gen(function* () {
    if ((yield* uncommitted(tree)) > 0) return false;
    if (pullMerged) return true;
    const head = (yield* git(main, ["rev-parse", "HEAD"])).trim();
    const origin = yield* originDefaultBranch(main).pipe(Effect.orElseSucceed(() => null));
    const count = yield* git(tree, ["rev-list", "--count", "HEAD", "--not", head, ...(origin === null ? [] : [origin])]);
    return count.trim() === "0";
  });

/** Folders git ignores that an install or a build makes again: losing them with a worktree loses nothing. */
const REMADE = new Set([
  "node_modules", "target", "dist", "build", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".cache", "coverage",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".gradle", ".dart_tool", "Pods", "DerivedData",
]);

async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const here = await readFile(a);
    return here.equals(await readFile(b));
  } catch {
    return false;
  }
}

/** What git ignores in the worktree `tree` that would be lost with it, such as an `.env.local`: `git status` calls the
 * folder clean and `git worktree remove` deletes these without asking. Leaves out what a build makes again, files the
 * main checkout holds the same copy of, and `.claude/`. */
export const ignoredOnlyHere = (main: string, tree: string): Effect.Effect<readonly string[], Failure> =>
  Effect.flatMap(status(tree, ["-z", "--ignored"]), (out) =>
    Effect.promise(async () => {
      const kept: string[] = [];
      for (const entry of out.split("\0")) {
        if (!entry.startsWith("!! ")) continue;
        const path = entry.slice(3);
        // Everything but the name of a file, whose own name says nothing about how it was made.
        const parents = path.includes("/") ? path.slice(0, path.lastIndexOf("/")).split("/") : [];
        if (parents.some((part) => part === ".claude" || REMADE.has(part)) || path.endsWith(".DS_Store")) continue;
        if (!(await sameFile(join(tree, path), join(main, path)))) kept.push(path);
      }
      return kept;
    }),
  );

/** Does not take `index.lock`, since Claude may be running git in the same folder. */
/** The commit HEAD resolves to, or null when it is unborn (an orphan worktree), which has no commits to count. */
const headCommit = (tree: string) => gitMaybe(tree, ["rev-parse", "--verify", "HEAD"]);

export const leftovers = (tree: string): Effect.Effect<Leftovers, Failure> =>
  Effect.gen(function* () {
    const files = lines(yield* status(tree)).filter((line) => line.trim() !== "").length;
    const count =
      (yield* headCommit(tree)) === null
        ? "0"
        : (yield* git(tree, ["rev-list", "--count", "HEAD", "--not", "--remotes"])).trim();
    return { files, unpushed: /^\d+$/.test(count) ? Number(count) : 0 };
  });

/** Commits the worktree's HEAD has that no branch, tag or remote contains: on a detached HEAD they would be lost
 * with the worktree, which `git worktree remove` deletes without asking. `--all` would count HEAD itself, so the
 * refs are named one by one. An unborn HEAD resolves to no commit, so nothing is stranded. */
export const unreachable = (tree: string): Effect.Effect<number, Failure> =>
  Effect.gen(function* () {
    if ((yield* headCommit(tree)) === null) return 0;
    const out = yield* git(tree, ["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"]);
    const count = out.trim();
    return /^\d+$/.test(count) ? Number(count) : 0;
  });

/** Remove a linked worktree, and its branch when m4code created it and the branch is fully merged. `discard` lets git
 * delete changed and new files. A Claude session that was just ended, and the programs it started, get `graceMs` to
 * exit before they count as still running. Returns a line for a toast. */
export const remove = (store: string, main: string, tree: string, discard: boolean, graceMs: number): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    if (pathKey(tree) === pathKey(main)) return yield* failure("Cannot remove the main checkout.");
    const listing = yield* git(main, ["worktree", "list", "--porcelain"]);
    if (blockOf(listing, tree) === null) return yield* failure(`${tree} is not a linked worktree of this repository.`);
    const deadline = (yield* Clock.currentTimeMillis) + graceMs;
    const name = basename(tree);
    const owned = createdByM4code(store, main, tree);
    const origin = yield* originDefaultBranch(main).pipe(Effect.orElseSucceed(() => ""));
    const defaultBranch = origin.startsWith("origin/") ? origin.slice("origin/".length) : null;
    const branch = (yield* gitMaybe(tree, ["branch", "--show-current"]))?.trim() || null;
    // A session that was ended leaves its lock behind. A lock set by anything else stays, and git then refuses.
    const reason = lockReason(listing, tree);
    if (reason?.startsWith("claude session")) {
      const pid = lockPid(reason);
      if (pid === null || (yield* stillRunning(pid, graceMs))) {
        return yield* failure(`A Claude session is still running in ${name} (${reason}).`);
      }
      yield* git(main, ["worktree", "unlock", "--", tree]);
    }
    const folderInUse = yield* deleteWorktreeWith(tree, discard, deadline, (args) => git(main, args));
    let message: string;
    if (branch === null) {
      message = `Removed worktree ${name}.`;
    } else if (owned && defaultBranch !== branch) {
      // With an upstream, branch -d checks that upstream, so pushing alone can make it succeed.
      const tip = `refs/heads/${branch}`;
      const integrated = defaultBranch === null
        ? yield* gitSucceeds(main, ["merge-base", "--is-ancestor", tip, "HEAD"])
        : (yield* gitSucceeds(main, ["merge-base", "--is-ancestor", tip, `refs/remotes/${origin}`])) ||
          (yield* gitSucceeds(main, ["merge-base", "--is-ancestor", tip, `refs/heads/${defaultBranch}`]));
      message = integrated && (yield* gitSucceeds(main, ["branch", "-d", "--", branch]))
        ? `Removed worktree ${name} and its merged branch ${branch}.`
        : `Removed worktree ${name}. The branch ${branch} is kept: it has commits that are not merged.`;
    } else {
      message = `Removed worktree ${name}. The branch ${branch} is kept.`;
    }
    if (folderInUse) {
      message += " Its folder is still in use by a program, such as a terminal or a tool Claude started. Delete it once that ends.";
    }
    return message;
  });

/**
 * `git worktree remove`, tried again while programs that are shutting down still hold something in the folder. On
 * Windows git deletes the files and the registration first and the folder last, so a program running in the folder
 * makes it fail with "Permission denied" although the worktree is gone; then only the leftover folder is retried.
 * Returns whether that folder could not be deleted before the deadline.
 */
export const deleteWorktreeWith = (
  tree: string,
  discard: boolean,
  deadline: number,
  run: (args: readonly string[]) => Effect.Effect<string, Failure>,
): Effect.Effect<boolean, Failure> =>
  Effect.gen(function* () {
    const args = ["worktree", "remove", ...(discard ? ["--force"] : []), "--", tree];
    for (;;) {
      const failed = yield* run(args).pipe(
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (failed === null) return false;
      // A failed lookup proves nothing about registration and must never authorize deleting files.
      const listing = yield* run(["worktree", "list", "--porcelain"]).pipe(
        Effect.mapError((error) => failure(`${failed.message}; could not verify worktree removal: ${error.message}`)),
      );
      if (blockOf(listing, tree) === null) return !(yield* deleteLeftover(tree, deadline));
      const busy = ["Permission denied", "being used by another process", "busy"].some((part) => failed.message.includes(part));
      if (!busy || (yield* Clock.currentTimeMillis) >= deadline) return yield* failed;
      yield* Effect.sleep(250);
    }
  });

/** Delete what git left of the folder; false when something still holds it at the deadline. */
const deleteLeftover = (tree: string, deadline: number): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    for (;;) {
      const gone = yield* Effect.promise(() => disk.promises.rm(tree, { recursive: true, force: true }).then(() => true, () => false));
      if (gone) return true;
      if ((yield* Clock.currentTimeMillis) >= deadline) return false;
      yield* Effect.sleep(250);
    }
  });

const stillRunning = (pid: number, graceMs: number): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + graceMs;
    while (processRunning(pid)) {
      if ((yield* Clock.currentTimeMillis) >= deadline) return true;
      yield* Effect.sleep(100);
    }
    return false;
  });

/** The part of `git worktree list --porcelain` output that describes the worktree in `tree`, if git lists it. */
export function blockOf(porcelain: string, tree: string): string | null {
  const found = porcelain.split("\n\n").find((block) => {
    const first = lines(block)[0] as string;
    return first.startsWith("worktree ") && pathKey(first.slice("worktree ".length)) === pathKey(tree);
  });
  return found ?? null;
}

/** The reason a worktree is locked (empty when none was given) in `git worktree list --porcelain` output. */
function lockReason(porcelain: string, tree: string): string | null {
  const block = blockOf(porcelain, tree);
  const line = block === null ? undefined : lines(block).find((l) => l === "locked" || l.startsWith("locked "));
  return line === undefined ? null : line.slice("locked".length).trim();
}

/** The process id in Claude Code's lock reason, `claude session <name> (pid <n>)`. */
export function lockPid(reason: string): number | null {
  const at = reason.lastIndexOf("(pid ");
  const match = at < 0 ? null : /^\+?(\d+)\)$/.exec(reason.slice(at + "(pid ".length));
  const pid = match ? Number(match[1]) : null;
  return pid !== null && pid <= 0xffffffff ? pid : null;
}
