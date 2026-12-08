/**
 * What a link in an agent's markdown should do. Agents write `src/foo.ts:42` as readily as a URL, and the desktop
 * window refuses anything that is not http(s) on the platform seam, so a relative link has to become an editor tab
 * here rather than a silent no-op.
 */
import { isAbsolutePath, joinPath } from "@/editor/editor.logic";

export type LinkTarget =
  | { kind: "external"; href: string }
  | { kind: "file"; path: string }
  /** Nothing to open: an anchor, another scheme, or a relative path with no folder to resolve it against. */
  | { kind: "none" };

/** `http://`, `mailto:`: the schemes the platform hand-off accepts. */
const EXTERNAL_SCHEME = /^(?:https?:\/\/|mailto:)/i;

/** Any scheme at all, so `javascript:`, `tel:` and `file:` are recognised as such and left alone. */
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * The path a relative link names, or null when it names no file: an anchor, another scheme, or nothing at all.
 * A trailing `:42` or `:42:7` is a line reference for the reader, not part of the name.
 */
export function filePathOf(href: string): string | null {
  const trimmed = href.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  // A Windows path looks like a scheme to the pattern above; it is a path, and the host wants it whole.
  if (ANY_SCHEME.test(trimmed) && !isAbsolutePath(trimmed)) return null;
  let path = trimmed;
  const hash = path.indexOf("#");
  if (hash !== -1) path = path.slice(0, hash);
  const line = /:(\d+)(?::\d+)?$/.exec(path);
  if (line) path = path.slice(0, line.index);
  path = path.replace(/^\.\//, "");
  return path === "" ? null : path;
}

/** Where a markdown link points: out of the app, into the editor, or nowhere. */
export function linkTarget(href: string, cwd: string | null): LinkTarget {
  const trimmed = href.trim();
  if (trimmed === "") return { kind: "none" };
  if (EXTERNAL_SCHEME.test(trimmed)) return { kind: "external", href: trimmed };
  const path = filePathOf(trimmed);
  if (path === null) return { kind: "none" };
  if (isAbsolutePath(path)) return { kind: "file", path };
  return cwd === null ? { kind: "none" } : { kind: "file", path: joinPath(cwd, path) };
}
