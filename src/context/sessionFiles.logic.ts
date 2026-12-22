import { resolvePath } from "@/editor/editor.logic";
import type { Entry } from "@/protocol/Entry";

const slashed = (path: string) => path.replaceAll("\\", "/");

/** Every file this session's own edits named, as an absolute path; an agent may name one relative to its folder. */
export function editedPaths(entries: readonly Entry[], cwd: string): string[] {
  const paths = new Set<string>();
  for (const entry of entries) {
    if (!("Tool" in entry) || entry.Tool.kind !== "edit") continue;
    for (const [path] of entry.Tool.locations) paths.add(slashed(resolvePath(cwd, path)));
    for (const item of entry.Tool.content) if ("Diff" in item) paths.add(slashed(resolvePath(cwd, item.Diff.path)));
  }
  return [...paths];
}

/**
 * The changed files split into this session's and everyone else's. A folder is shared: another session, or the user,
 * may have changed files in it, and those should not go into this session's commit unasked. What a command wrote is not
 * known to be this session's, so it counts as the others'.
 */
export function splitChanges<T extends { path: string }>(files: readonly T[], edited: readonly string[], cwd: string): { own: T[]; others: T[] } {
  const folder = `${slashed(cwd).replace(/\/$/, "")}/`;
  const own: T[] = [];
  const others: T[] = [];
  for (const file of files) {
    // Git names a file from the top of the checkout, which is the session's folder or one above it.
    const tail = `/${slashed(file.path)}`;
    (edited.some((name) => name.endsWith(tail) && folder.startsWith(name.slice(0, 1 - tail.length))) ? own : others).push(file);
  }
  return { own, others };
}
