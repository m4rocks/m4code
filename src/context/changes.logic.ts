import { resolvePath } from "@/editor/editor.logic";

function pathsOverlap(a: string, b: string): boolean {
  const left = a.replaceAll("\\", "/").replace(/\/$/, "");
  const right = b.replaceAll("\\", "/").replace(/\/$/, "");
  if (left.length === 0 || right.length === 0) return false;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** Whether a `filesChanged` event touching `paths` under `root` affects `target`. */
export function pathsTouch(root: string, paths: string[], target: string): boolean {
  if (paths.length === 0) return pathsOverlap(root, target);
  return paths.some((path) => pathsOverlap(resolvePath(root, path), target));
}
