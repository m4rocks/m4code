/** Paths compared and shown the same way everywhere. */
import { homedir } from "node:os";

const WINDOWS = process.platform === "win32";

export const homeDir = (): string | null => homedir() || null;

const RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\..*)?$/i;

/**
 * Strips the Windows verbatim prefix (`\\?\`) so paths compare and display normally, where the path means the same
 * without it: a drive path, short enough, with no reserved name and nothing the prefix was keeping as written.
 */
export function cleanPath(path: string): string {
  if (!WINDOWS || !/^\\\\\?\\[A-Za-z]:\\/.test(path)) return path;
  const plain = path.slice(4);
  if (plain.length > 259) return path;
  const names = plain.slice(3).split("\\");
  if (names.at(-1) === "") names.pop();
  const safe = names.every((name) => !/[<>:"/|?*]/.test(name) && Array.from(name).every((c) => c >= " ") && !/[. ]$/.test(name) && !RESERVED.test(name.trimEnd()) && name !== "");
  return safe ? plain : path;
}

/** Canonical display form: no verbatim prefix, native separators, no trailing separator. */
export function normalize(path: string): string {
  const clean = cleanPath(path);
  if (WINDOWS && clean.startsWith("\\\\?\\")) return clean.replace(/(?<=[^:\\])\\+$/, "");
  const separator = WINDOWS ? "\\" : "/";
  const splitter = WINDOWS ? /[\\/]+/ : /\/+/;
  // The drive or the share is kept as written.
  const prefix = WINDOWS ? (/^([A-Za-z]:|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.exec(clean)?.[0] ?? "") : "";
  const rest = clean.slice(prefix.length);
  const rooted = splitter.test(rest.charAt(0));
  const names = rest.split(splitter).filter((name, at, all) => name !== "" && (name !== "." || (at === 0 && !rooted && prefix === "" && all.length > 0)));
  const root = rooted || (prefix.length > 2 && names.length === 0 && rest !== "") ? separator : "";
  return prefix + root + names.join(separator);
}

/** Path equality and containment that ignores case and separators on Windows. */
export function pathKey(path: string): string {
  const key = cleanPath(path).replaceAll("\\", "/").replace(/\/+$/, "");
  return WINDOWS ? key.toLowerCase() : key;
}

export function isSameOrUnder(child: string, parent: string): boolean {
  const c = pathKey(child);
  const p = pathKey(parent);
  return c === p || c.startsWith(`${p}/`);
}

/** The folders of a `PATH`. On Windows a quoted one may hold the separator. */
export function splitPaths(value: string): string[] {
  if (!WINDOWS) return value.split(":");
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of value) {
    if (char === '"') quoted = !quoted;
    else if (char === ";" && !quoted) {
      out.push(current);
      current = "";
    } else current += char;
  }
  out.push(current);
  return out;
}

/** The `PATH` of these folders, or `null` when one of them cannot be written in it. */
export function joinPaths(dirs: readonly string[]): string | null {
  if (!WINDOWS) return dirs.some((dir) => dir.includes(":")) ? null : dirs.join(":");
  if (dirs.some((dir) => dir.includes('"'))) return null;
  return dirs.map((dir) => (dir.includes(";") ? `"${dir}"` : dir)).join(";");
}
