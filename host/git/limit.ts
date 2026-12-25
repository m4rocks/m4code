/** Limiting a git command to the paths a client chose. */
import type { Effect } from "effect";

import type { Failure } from "../base/errors.ts";
import { git, type GitOptions } from "./exec.ts";

/** `args`, limited to `paths` when there are any to limit it to. `:(literal)`, so a file named with a `*` is that file
 * and not a pattern. */
export function limited(args: readonly string[], paths: readonly string[] | null): readonly string[] {
  return paths === null ? args : [...args, "--", ...paths.map((path) => `:(literal)${path}`)];
}

export const gitLimited = (
  cwd: string,
  args: readonly string[],
  paths: readonly string[] | null,
  options: GitOptions = {},
): Effect.Effect<string, Failure> => git(cwd, limited(args, paths), options);
