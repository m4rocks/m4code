import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";
import { dataDir } from "../datadir.ts";
import { type Access, canonical, home } from "../files/access.ts";
import { isSameOrUnder, pathKey } from "../platform/paths.ts";
import type { Db } from "../store/db.ts";

const SYSTEM_FOLDERS =
  process.platform === "win32"
    ? ["C:/Program Files", "C:/Program Files (x86)", "C:/ProgramData", "C:/Windows"]
    : ["/bin", "/boot", "/dev", "/etc", "/lib", "/proc", "/sbin", "/sys", "/usr"];

/**
 * Folders that are never a project: a filesystem root, the home folder itself, and the system folders that hold the
 * machine's own programs and settings. `path` is resolved already, so the roots are resolved too: `/etc` is a link to
 * `/private/etc` on macOS.
 */
export function isReservedFolder(path: string, homeFolder: string = home()): boolean {
  if (dirname(path) === path || pathKey(path) === pathKey(homeFolder)) return true;
  return SYSTEM_FOLDERS.some((root) => {
    const real = canonical(root);
    return real !== null && isSameOrUnder(path, real);
  });
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The folders this host works in, and which paths a client may name. */
export class Folders implements Access {
  readonly #db: Db;
  readonly #data: string;
  readonly #home: string;

  constructor(db: Db, data: string, homeFolder: string = home()) {
    this.#db = db;
    this.#data = data;
    this.#home = homeFolder;
  }

  /**
   * A client's path, resolved. Links and `..` are followed first, so a path cannot pass the guard as one folder and then
   * be used as another. A path that does not exist yet is resolved through the folder it would land in.
   */
  resolve(path: string): string | null {
    if (path === "") return null;
    // On Unix `..` is left for the file system, which follows the links before it.
    const asked = process.platform === "win32" ? resolve(path) : path.startsWith("/") ? path : `${process.cwd()}/${path}`;
    const real = canonical(asked);
    if (real !== null) return real;
    const name = basename(asked);
    if (name === "" || name === "..") return null;
    const folder = canonical(dirname(asked));
    return folder === null ? null : join(folder, name);
  }

  roots(): readonly string[] {
    return [this.#data, dataDir(), this.#home, ...this.#db.projects().map((project) => project.path)];
  }

  /** Whether a client may read or write this path: under a project, the user's home, or the host's data folder. Both sides
   * are resolved, because a root stored through a link only matches once both are. */
  readonly allows = (path: string): boolean => {
    const real = this.resolve(path);
    if (real === null) return false;
    return this.roots().some((root) => {
      const folder = canonical(root);
      return folder !== null && isSameOrUnder(real, folder);
    });
  };

  /**
   * A folder a client wants to work in, resolved: it must exist, be a folder, and not be a system folder. `anywhere` (the
   * `orchestrate` scope, or a call the host makes itself) also lets it be outside the folders above, since a folder
   * outside home becomes a trusted project.
   */
  workspace(raw: string, anywhere: boolean): Effect.Effect<string, RpcError> {
    return Effect.suspend(() => {
      const path = this.resolve(raw);
      if (path === null) return refuse("not_found", `${raw} does not exist.`);
      if (!isFolder(path)) return refuse("not_found", `${path} is not a folder.`);
      if (isReservedFolder(path, this.#home)) return refuse("bad_request", `${path} is a system folder, not a project.`);
      if (!anywhere && !this.allows(path)) return refuse("forbidden", `${path} is outside the folders this host may work in.`);
      return Effect.succeed(path);
    });
  }
}
