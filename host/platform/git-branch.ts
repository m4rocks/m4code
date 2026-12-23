/** The checked-out branch, read from the repository's own files without running git. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

/** The git folder of the repository holding `path`: the nearest `.git`, or a bare repository itself. */
function gitDir(path: string): string | null {
  let dir = resolve(path);
  if (!existsSync(dir)) return null;
  while (true) {
    const dot = join(dir, ".git");
    if (existsSync(dot)) {
      if (statSync(dot).isDirectory()) return dot;
      // A worktree or a submodule: a file that says where its folder is.
      const to = /^gitdir: (.+)$/m.exec(read(dot) ?? "")?.[1];
      return to === undefined ? null : resolve(dir, to);
    }
    if (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")) && existsSync(join(dir, "refs"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The short name of the branch at `path`, or `null` for a detached or unborn head and for no repository. */
export function gitBranch(path: string): string | null {
  const dir = gitDir(path);
  if (dir === null) return null;
  const ref = /^ref: (.+)$/.exec(read(join(dir, "HEAD")) ?? "")?.[1];
  if (ref === undefined) return null;
  // Refs are shared by every worktree, in the folder `commondir` names.
  const shared = resolve(dir, read(join(dir, "commondir")) ?? ".");
  const exists = read(join(shared, ref)) !== null || (read(join(shared, "packed-refs")) ?? "").split(/\r?\n/).some((line) => line.endsWith(` ${ref}`));
  if (!exists) return null;
  return ref.replace(/^refs\/(heads|tags|remotes)\/|^refs\//, "") || null;
}
