/** The checks on the paths a client names in a `git.*` call. */
import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";

const WINDOWS = process.platform === "win32";

/** Whether a part of a path would leave the folder it is read in: `..`, or a drive letter. */
const climbs = (part: string) => part === ".." || (WINDOWS && /^[A-Za-z]:/.test(part));

/** A file or folder a client named inside the folder it named, never somewhere above it. */
export const relative = (raw: string): Effect.Effect<string, RpcError> => {
  const path = raw.trim().replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const parts = path.split(WINDOWS ? /[\\/]/ : "/");
  // An empty first part is a path from the root.
  const outside = path === "" || parts[0] === "" || parts.some(climbs);
  return outside ? Effect.fail(refuse("bad_request", `${path} is not a path inside the folder.`)) : Effect.succeed(path);
};

/** The files a commit is limited to, each checked as `relative` checks one. */
export const relatives = (paths: readonly string[] | null): Effect.Effect<readonly string[] | null, RpcError> =>
  paths === null ? Effect.succeed(null) : Effect.forEach(paths, relative);

/** Reviewed paths use git's exact spelling. Normalizing here could select a different file. */
export const reviewPath = (path: string): Effect.Effect<string, RpcError> => {
  const inexact =
    path.includes("\0") ||
    (WINDOWS && path.includes("\\")) ||
    path.split("/").some((part) => part === "" || part === "." || climbs(part));
  return inexact
    ? Effect.fail(refuse("bad_request", "Use exact file paths relative to the checkout for a review."))
    : Effect.succeed(path);
};

/** The one path `git.diff` is limited to, checked before the folder is. */
export const checkDiffPath = (path: string | null, review: boolean): Effect.Effect<string | null, RpcError> =>
  path === null ? Effect.succeed(null) : review ? reviewPath(path) : relative(path);
