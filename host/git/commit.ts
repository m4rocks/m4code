/** Branch listing, switching and creation. */
import { Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { git, gitMaybe, gitSucceeds } from "./exec.ts";

export const hasOrigin = (cwd: string): Effect.Effect<boolean> => gitSucceeds(cwd, ["remote", "get-url", "origin"]);

/** A branch that a working tree has checked out. */
export interface Held {
  readonly branch: string;
  readonly tree: string;
  readonly folder: string;
}

export interface BranchList {
  readonly names: readonly string[];
  readonly current: string | null;
  readonly elsewhere: readonly Held[];
  readonly local: readonly string[];
  readonly default: string | null;
  readonly worktreePaths: readonly string[];
}

const after = (line: string, prefix: string): string | null => (line.startsWith(prefix) ? line.slice(prefix.length) : null);

export const branches = (cwd: string): Effect.Effect<BranchList, Failure> =>
  Effect.gen(function* () {
    const [refsText, currentText, worktrees, head] = yield* Effect.all(
      [
        git(cwd, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/remotes/origin"]),
        git(cwd, ["branch", "--show-current"]),
        git(cwd, ["worktree", "list", "--porcelain", "-z"]),
        gitMaybe(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
      ],
      { concurrency: "unbounded" },
    );
    const refs = refsText.split("\n").filter((line) => line !== "");
    const current = currentText.trim() || null;
    const worktreePaths = worktrees.split("\0").flatMap((line) => after(line, "worktree ") ?? []);
    const elsewhere = checkedOut(worktrees).filter((held) => held.branch !== current);
    const local = refs.flatMap((ref) => after(ref, "refs/heads/") ?? []);
    const fallback = head === null ? null : head.trim().replace(/^(?:origin\/)+/, "");
    const names = new Set(refs.flatMap((ref) => after(ref, "refs/heads/") ?? after(ref, "refs/remotes/origin/") ?? []));
    names.delete("HEAD");
    return { names: [...names], current, elsewhere, local, default: fallback, worktreePaths };
  });

function checkedOut(porcelain: string): Held[] {
  return porcelain.split("\0\0").flatMap((block, i) => {
    const lines = block.split("\0");
    const path = lines.map((line) => after(line, "worktree ")).find((found) => found !== null);
    const branch = lines.map((line) => after(line, "branch refs/heads/")).find((found) => found !== null);
    if (path === undefined || branch === undefined) return [];
    const tree = i === 0 ? "main checkout" : (path.split(/[/\\]/).at(-1) ?? path);
    return [{ branch, tree, folder: path }];
  });
}

/** Why `name` is not a branch name by git's ref rules, or null. A leading dash is refused so a name cannot act as a
 * CLI flag. */
export function checkBranchName(name: string): string | null {
  const unusable = (part: string) => part === "" || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock");
  const bad =
    name === "" ||
    name.startsWith("-") ||
    name === "@" ||
    name === "HEAD" ||
    name.includes("..") ||
    name.includes("@{") ||
    // Whitespace, control characters and what git reads as syntax.
    /[\p{White_Space}\p{Cc}~^:?*[\\]/u.test(name) ||
    name.split("/").some(unusable);
  return bad ? `“${name}” is not a valid branch name.` : null;
}

const checked = (name: string): Effect.Effect<void, Failure> => {
  const why = checkBranchName(name);
  return why === null ? Effect.void : Effect.fail(failure(why));
};

export const switchBranch = (cwd: string, name: string): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    yield* checked(name);
    yield* git(cwd, ["switch", "--", name]);
    return `Switched to ${name}`;
  });

export const createBranch = (cwd: string, name: string): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    yield* checked(name);
    if (!(yield* hasOrigin(cwd))) {
      yield* git(cwd, ["switch", "-c", name]);
      return `Created ${name}`;
    }
    yield* git(cwd, ["fetch", "origin"]);
    const base = yield* originDefaultBranch(cwd);
    yield* git(cwd, ["switch", "--no-track", "-c", name, base]);
    return `Created ${name} from ${base}`;
  });

export const originDefaultBranch = (cwd: string): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const known = yield* gitMaybe(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    if (known !== null) return known.trim();
    const out = yield* git(cwd, ["ls-remote", "--symref", "origin", "HEAD"]);
    for (const line of out.split("\n")) {
      const rest = after(line, "ref: refs/heads/");
      const tab = rest?.indexOf("\t") ?? -1;
      if (rest !== null && tab >= 0) return `origin/${rest.slice(0, tab)}`;
    }
    return yield* failure("could not find origin's default branch");
  });

export const pruneWorktrees = (mainCheckout: string): Effect.Effect<void, Failure> =>
  Effect.asVoid(git(mainCheckout, ["worktree", "prune"]));
