/** Where a checkout starts; every path git answers with is relative to it. */
import { resolve, sep } from "node:path";

import { Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { git } from "./exec.ts";
import { discover } from "./repository.ts";

/** The working tree root holding `cwd`. Read from `.git`, which costs no process; git is asked only when that finds
 * none, and says why. */
export const root = (cwd: string): Effect.Effect<string, Failure> =>
  Effect.suspend(() => {
    const repo = discover(cwd);
    const inside = repo !== null && `${resolve(cwd)}${sep}`.startsWith(`${repo.gitDir}${sep}`);
    if (repo?.workdir && !inside) return Effect.succeed(repo.workdir);
    return Effect.map(git(cwd, ["rev-parse", "--show-toplevel"]), (out) => resolve(out.trim()));
  });

/** The branch the checkout at `tree` has out. */
export const currentBranch = (tree: string): Effect.Effect<string, Failure> =>
  Effect.flatMap(git(tree, ["branch", "--show-current"]), (out) => {
    const name = out.trim();
    return name === "" ? Effect.fail(failure("This checkout is not on a branch.")) : Effect.succeed(name);
  });
