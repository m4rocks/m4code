/** Which of the host's folders a client's path may name. */
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";
import { disk } from "../platform/disk.ts";
import { isSameOrUnder } from "../platform/paths.ts";

const { lstatSync, realpathSync } = disk;

export interface Access {
  /** The host's own guard, against the folders as it stores them. */
  readonly allows: (path: string) => boolean;
  /** The data folder, the home folder and every project: the roots the guard is made of. */
  readonly roots: () => readonly string[];
}

export function canonical(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** `asked`, from the root, with its links and `..` followed. A path that does not exist yet is resolved through the
 * folder it would land in. Null when it has no such folder, or is a link that leads nowhere: writing through one creates
 * its target, wherever that is. */
export function landing(asked: string): string | null {
  const found = canonical(asked);
  if (found !== null) return found;
  const parts = split(asked);
  const folder = parts && canonical(parts[0]);
  if (!parts || !folder) return null;
  const path = join(folder, parts[1]);
  try {
    return lstatSync(path).isSymbolicLink() ? null : path;
  } catch {
    return path;
  }
}

let cachedHome: string | null = null;

/** The user's home folder, resolved the same way every listed path is, so the two compare equal. Resolved once. */
export function home(): string {
  return (cachedHome ??= canonical(homedir()) ?? homedir());
}

const notAPath = (raw: string) => refuse("bad_request", `${raw} is not a path.`);

/** `raw` from the root. On Unix `..` stays, to be resolved after the links before it. */
function absolute(raw: string): Effect.Effect<string, RpcError> {
  if (raw === "") return Effect.fail(notAPath(raw));
  if (process.platform === "win32") return Effect.succeed(resolve(raw));
  return Effect.succeed(isAbsolute(raw) ? raw : `${process.cwd()}/${raw}`);
}

/** The folder and name of a path, when it has both. */
function split(path: string): [string, string] | null {
  const name = basename(path);
  return name === "" || name === ".." || dirname(path) === path ? null : [dirname(path), name];
}

const noFolder = () => refuse("not_found", "That folder does not exist.");

/** A client's path, resolved: links and `..` are resolved first, so a path cannot pass a check as one folder and be
 * used as another. */
const resolved = (raw: string): Effect.Effect<string, RpcError> =>
  Effect.flatMap(absolute(raw), (asked) => {
    const path = landing(asked);
    if (path !== null) return Effect.succeed(path);
    const parts = split(asked);
    if (!parts) return Effect.fail(notAPath(raw));
    return canonical(parts[0]) === null ? Effect.fail(noFolder()) : Effect.fail(outside());
  });

const SENSITIVE_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".kube"] as const;

/** The credential stores under home, resolved fresh each time: a folder may become a symlink after the last check. */
function sensitiveHomeDirs(userHome: string): readonly string[] {
  return SENSITIVE_HOME_DIRS.map((dir) => canonical(join(userHome, dir)) ?? join(userHome, dir));
}

/** The guard's roots resolved now, because a root that is a link may point somewhere else than it did before. */
function resolvedRoots(access: Access): readonly (string | null)[] {
  return access.roots().map((root) => canonical(root));
}

/** Sensitive credential stores directly under the user's home folder are never opened via the ambient home root. */
function isSensitiveHomePath(path: string, access: Access): boolean {
  const userHome = home();
  for (const blocked of sensitiveHomeDirs(userHome)) {
    if (!isSameOrUnder(path, blocked)) continue;
    // Allow only if the user explicitly added that folder (or a subfolder) as a project root, not via the home root.
    const explicitlyAdded = resolvedRoots(access).some(
      (real) => real !== null && real !== userHome && isSameOrUnder(real, blocked) && isSameOrUnder(path, real),
    );
    if (!explicitlyAdded) return true;
  }
  return false;
}

/** The host's guard, and the same guard against resolved roots, because the stored ones may be reached through a link
 * (or `/tmp` for `/private/tmp` on macOS). */
function allowed(access: Access, path: string): boolean {
  if (isSensitiveHomePath(path, access)) return false;
  if (access.allows(path)) return true;
  return resolvedRoots(access).some((real) => real !== null && isSameOrUnder(path, real));
}

const outside = () => refuse("forbidden", "That path is outside what this host can open.");

/** A client's path, resolved and then checked against the host's guard. */
export const guarded = (access: Access, raw: string): Effect.Effect<string, RpcError> =>
  Effect.filterOrFail(resolved(raw), (path) => allowed(access, path), outside);

/** Where an image shown in chat may come from. Agents leave screenshots and renders wherever they like (a temp folder,
 * a scratch drive), so beyond `guarded`'s folders any path is fine except a system folder. The caller still checks that
 * the file is an image. */
export const guardedImage = (
  access: Access,
  raw: string,
  reserved: (path: string) => boolean,
): Effect.Effect<string, RpcError> =>
  Effect.filterOrFail(resolved(raw), (path) => allowed(access, path) || !reserved(path), outside);

/** An entry the client names to move, copy or delete: its folder resolved and checked, its own name kept, so a link is
 * the link and not what it points at (deleting a link must not delete its target). */
export const guardedEntry = (access: Access, raw: string): Effect.Effect<string, RpcError> =>
  Effect.gen(function* () {
    const parts = split(yield* absolute(raw));
    if (!parts) return yield* notAPath(raw);
    const folder = canonical(parts[0]);
    if (folder === null) return yield* noFolder();
    const path = join(folder, parts[1]);
    if (!allowed(access, path)) return yield* outside();
    return path;
  });
