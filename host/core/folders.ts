import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";
import { dataDir } from "../datadir.ts";
import { type Access, canonical, home, landing } from "../files/access.ts";
import { isSameOrUnder, pathKey } from "../platform/paths.ts";
import type { Db } from "../store/db.ts";

const SYSTEM_FOLDERS =
  process.platform === "win32"
    ? ["C:/Program Files", "C:/Program Files (x86)", "C:/ProgramData", "C:/Windows"]
    : ["/bin", "/boot", "/dev", "/etc", "/lib", "/proc", "/sbin", "/sys", "/usr"];

/**
 * Folders that are never a project: a filesystem root, the home folder itself, and the system folders that hold the
 * machine's own programs and settings. `path` is resolved already, so the roots are resolved too: `/etc` is a link to
 * `/private/etc` on macOS. Only resolved roots are cached, so one missing now is looked for again later.
 */
const canonicalSystemFolders = new Map<string, string>();

export function isReservedFolder(path: string, homeFolder: string = home()): boolean {
  if (dirname(path) === path || pathKey(path) === pathKey(homeFolder)) return true;
  for (const root of SYSTEM_FOLDERS) {
    let real = canonicalSystemFolders.get(root);
    if (real === undefined) {
      const found = canonical(root);
      if (found === null) continue;
      canonicalSystemFolders.set(root, found);
      real = found;
    }
    if (isSameOrUnder(path, real)) return true;
  }
  return false;
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

interface RootCache {
  readonly key: string;
  readonly roots: readonly string[];
}

/** The folders this host works in, and which paths a client may name. */
export class Folders implements Access {
  readonly #db: Db;
  readonly #data: string;
  readonly #home: string;
  #rootCache: RootCache | null = null;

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
    return landing(asked);
  }

  /**
   * The raw roots, rebuilt when the projects list changes. Their canonical targets are resolved on every check, because
   * a project path may be a link that is retargeted while the host runs.
   */
  #rootInfo(): RootCache {
    const projects = this.#db.projects();
    const data = dataDir();
    const key = `${data}\0${projects.map((project) => project.path).join("\0")}`;
    if (this.#rootCache?.key === key) return this.#rootCache;
    const roots = [this.#data, data, this.#home, ...projects.map((project) => project.path)];
    this.#rootCache = { key, roots };
    return this.#rootCache;
  }

  roots(): readonly string[] {
    return this.#rootInfo().roots;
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
