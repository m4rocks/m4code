/**
 * The window's pages: the built client served from `m4code-window://app`, with the app's content security policy.
 * Nothing else is reachable through the scheme.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
const INLINE_HANDLER = /\son[a-z]+\s*=\s*"([^"]*)"/gi;

const hashOf = (text: string): string => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

/**
 * The page's policy. The build writes its import map into the page inline (`build.chunkImportMap`), and the page has a
 * reload button with an inline handler, so both are allowed by their hashes and nothing else inline is.
 */
export function contentSecurityPolicy(html: string): string {
  // Parsers turn CR LF into LF before a script's text is hashed.
  const page = html.replaceAll("\r\n", "\n");
  const scripts = [...page.matchAll(INLINE_SCRIPT)].map((found) => hashOf(found[1]!));
  const handlers = [...page.matchAll(INLINE_HANDLER)].map((found) => hashOf(found[1]!));
  const script = ["'self'", "'wasm-unsafe-eval'", ...scripts, ...(handlers.length > 0 ? ["'unsafe-hashes'", ...handlers] : [])];
  return [
    "default-src 'self'",
    "connect-src 'self' http: https: ws: wss:",
    "img-src 'self' data: blob: http: https:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    `script-src ${script.join(" ")}`,
  ].join("; ");
}

/** The file under `root` that a page address asks for, or null when it asks for something outside it. */
export function fileFor(root: string, pathname: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (path.includes("\0")) return null;
  const found = resolve(root, `.${path === "/" ? "/index.html" : path}`);
  return found.startsWith(resolve(root) + sep) ? found : null;
}

export interface Served {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | null;
}

const NOT_FOUND: Served = { status: 404, headers: { "content-type": "text/plain" }, body: null };
/** Keep hot startup assets in RAM so `m4code-window://app` avoids repeated disk reads on reload. */
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;

/** Answers requests for the files of the built client in `root`. */
export function webFiles(root: string): (url: string) => Promise<Served> {
  let policy: Promise<string> | null = null;
  const cache = new Map<string, Served>();
  let cachedBytes = 0;

  const remember = (key: string, entry: Served): void => {
    const size = entry.body?.byteLength ?? 0;
    if (size === 0 || size > MAX_ENTRY_BYTES) return;
    while (cachedBytes + size > MAX_CACHE_BYTES && cache.size > 0) {
      const oldest = cache.entries().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest[0]);
      cachedBytes -= oldest[1].body?.byteLength ?? 0;
    }
    cache.set(key, entry);
    cachedBytes += size;
  };

  return async (url) => {
    const { host, pathname } = new URL(url);
    const file = host === "app" ? fileFor(root, pathname) : null;
    if (file === null) return NOT_FOUND;
    // An empty page of the app's origin, for carrying storage over before the client runs.
    if (pathname === "/__blank") return { status: 200, headers: { "content-type": TYPES[".html"]! }, body: new Uint8Array() };
    const hit = cache.get(file);
    if (hit !== undefined) {
      cache.delete(file);
      cache.set(file, hit);
      return hit;
    }
    let body: Uint8Array;
    try {
      body = await readFile(file);
    } catch {
      return NOT_FOUND;
    }
    policy ??= readFile(join(root, "index.html"), "utf8").then(contentSecurityPolicy);
    const immutable = pathname.startsWith("/assets/");
    const served: Served = {
      status: 200,
      headers: {
        "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
        "content-security-policy": await policy,
        "x-content-type-options": "nosniff",
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      },
      body,
    };
    remember(file, served);
    return served;
  };
}
