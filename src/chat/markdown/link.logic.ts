/**
 * What a link in an agent's markdown should do. Agents write `src/foo.ts:42` as readily as a URL, and the desktop
 * window refuses anything that is not http(s) on the platform seam, so a relative link has to become an editor tab
 * here rather than a silent no-op.
 */
import { isAbsolutePath, joinPath } from "@/editor/editor.logic";

type LinkTarget =
  | { kind: "external"; href: string }
  | { kind: "file"; path: string }
  /** Nothing to open: an anchor, another scheme, or a relative path with no folder to resolve it against. */
  | { kind: "none" };

/** `http://`, `mailto:`: the schemes the platform hand-off accepts. */
const EXTERNAL_SCHEME = /^(?:https?:\/\/|mailto:)/i;

/** Any scheme at all, so `javascript:`, `tel:` and `file:` are recognised as such and left alone. */
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** A file name with a line or a range of lines after it, whose name `ANY_SCHEME` would take for a scheme. */
const FILE_LINE = /^[^:?#]*\.(?!\d+:|localhost:)[^.:/?#]+:\d+(?:-\d+|:\d+)?$/;

/**
 * The path a relative link names, or null when it names no file: an anchor, another scheme, or nothing at all.
 * A trailing `:42`, `:42:7` or `:42-50` is a line reference for the reader, not part of the name.
 */
function filePathOf(href: string): string | null {
  const trimmed = href.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  if (/^file:\/\//i.test(trimmed)) return pathOfFileUrl(trimmed);
  // A Windows path looks like a scheme to the pattern above; it is a path, and the host wants it whole.
  if (ANY_SCHEME.test(trimmed) && !isAbsolutePath(trimmed) && !FILE_LINE.test(trimmed)) return null;
  let path = trimmed;
  const hash = path.indexOf("#");
  if (hash !== -1) path = path.slice(0, hash);
  const line = /:(\d+)(?:-\d+|:\d+)?$/.exec(path);
  if (line) path = path.slice(0, line.index);
  path = path.replace(/^\.\//, "");
  if (!path) return null;
  try {
    return decodeURIComponent(path);
  } catch {
    // A literal percent in a file name need not start a URL escape.
    return path;
  }
}

/** The path of a `file://` URL, `/C:/…` read as `C:/…`; null when it does not parse. */
function pathOfFileUrl(url: string): string | null {
  try {
    const decoded = decodeURIComponent(new URL(url).pathname);
    return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return null;
  }
}

/**
 * Whether react-markdown's URL check must leave `href` alone: a `file://` URL, a Windows path such as `C:/a.ts` or
 * `README.md:12`, which it would otherwise read as an unknown scheme and blank out.
 */
export function isLocalFileHref(href: string): boolean {
  return /^file:\/\//i.test(href) || isAbsolutePath(href) || FILE_LINE.test(href);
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

/** Private, loopback, raw-IP, and non-public hostnames must never be sent to an external favicon service or probed locally. */
function isPublicHostname(hostname: string): boolean {
  if (!hostname.includes(".")) return false;
  if (hostname.startsWith("[") && hostname.endsWith("]")) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return false;
  for (const suffix of [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".arpa"]) {
    if (hostname.endsWith(suffix)) return false;
  }
  return true;
}

/** The favicon a link's site should show, or null for non-http(s), local, private, or internal hosts. */
export function faviconUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") return null;
  const host = url.hostname.toLowerCase();
  if (!isPublicHostname(host)) return null;
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`;
}

/** An issue or pull request URL, including links to its discussion or files. */
export function githubItem(href: string): { repo: string; pull: boolean; number: number } | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return null;
    const match = /^\/([^/]+)\/([^/]+)\/(issues|pull)\/([1-9]\d*)(?:\/|$)/i.exec(url.pathname);
    if (!match) return null;
    const number = Number(match[4]);
    return Number.isSafeInteger(number) ? { repo: `${match[1]}/${match[2]}`.toLowerCase(), pull: match[3].toLowerCase() === "pull", number } : null;
  } catch {
    return null;
  }
}
