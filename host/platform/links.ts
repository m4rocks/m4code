/** Directory links: a junction on Windows (no admin rights or Developer Mode needed) and a symlink elsewhere. */
import { lstatSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";

/** Creates a link at `link` to the folder `target`. Throws what the file system threw. */
export function linkDir(target: string, link: string): void {
  if (process.platform === "win32") symlinkSync(resolve(target), link, "junction");
  else symlinkSync(target, link);
}

/** Removes a directory link without touching what it points to, whether or not that is still there. */
export function removeDirLink(path: string): void {
  if (process.platform !== "win32") return unlinkSync(path);
  const found = lstatSync(path);
  if (found.isDirectory()) return rmdirSync(path);
  if (!found.isSymbolicLink()) return unlinkSync(path);
  // A junction and a directory link go with `rmdir`; a file link does not.
  try {
    rmdirSync(path);
  } catch {
    unlinkSync(path);
  }
}
