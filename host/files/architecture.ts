/**
 * The on-demand source map: the same bounded walk and definition heuristic as Quick Open, plus candidate imports. Never
 * runs project code or compiler plugins. Plain data in and out and no shared state, so it can run in a worker thread.
 */
import { constants, statSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { extname, join, sep } from "node:path";

import { Effect, Option, Semaphore } from "effect";

import type { Architecture } from "@/protocol/Architecture";
import type { CodeSymbol } from "@/protocol/CodeSymbol";

import { type Failure, failure } from "../base/errors.ts";
import { filesOf, list } from "../files.ts";
import { byBytes } from "../git/order.ts";
import { definition, relativeTo, SYMBOL_FILE_LIMIT } from "./definition.ts";
import { type Family, familyOf, normalizeParts, Reader, Resolver } from "./imports.ts";
import { scanning, WALK_LIMIT } from "./search.ts";
import { lines, pacer, trim } from "./text.ts";

export const FILE_LIMIT = 2500;
const SYMBOL_LIMIT = 8000;
export const IMPORT_LIMIT = 8000;
// Unresolvable candidates are dropped later, so collect more than will be sent.
const CANDIDATE_LIMIT = 40_000;
const GENERATED_DIRS = new Set([
  "node_modules", "target", "dist", "vendor", ".venv", "build", "out", "coverage", ".next", ".nuxt", ".svelte-kit", "__generated__",
]);
const SOURCE_DIRS = new Set(["src", "lib", "app", "crates", "packages"]);
/** Scanned for definitions only: their imports name namespaces or gems rather than files. */
const DEFINITIONS_ONLY = new Set(["swift", "rb", "php", "cs", "dart"]);
const BUDGET = 32 * 1024 * 1024;

export interface Edge {
  readonly from: string;
  readonly to: string;
  readonly line: number;
  readonly specifier: string;
}

/** The scan before it is indexed for the wire. */
export interface Scan {
  /** In byte order. */
  readonly files: readonly string[];
  readonly symbols: readonly CodeSymbol[];
  readonly imports: readonly Edge[];
  readonly truncated: boolean;
  readonly skipped: number;
}

/** The scan as a client gets it, without the components. */
export function indexed(scan: Scan): Architecture {
  const index = new Map(scan.files.map((file, i) => [file, i]));
  return {
    files: [...scan.files],
    symbols: scan.symbols.flatMap((s) => {
      const file = index.get(s.path);
      return file === undefined ? [] : [{ file, line: s.line, name: s.name, kind: s.kind }];
    }),
    imports: scan.imports.flatMap((e) => {
      const [from, to] = [index.get(e.from), index.get(e.to)];
      return from === undefined || to === undefined ? [] : [{ from, to, line: e.line, specifier: e.specifier }];
    }),
    truncated: scan.truncated,
    skipped: scan.skipped,
    components: [],
    owners: [],
    project: "",
    job: null,
  };
}

/** A file's text, at most `limit` bytes of it, without following a link put there since `seen` was read. */
async function sourceBytes(path: string, limit: number, seen: { ino: number; dev: number } | null): Promise<Buffer> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    const meta = await file.stat();
    if (!meta.isFile() || (seen && (meta.ino !== seen.ino || meta.dev !== seen.dev))) throw new Error("Not a regular source file");
    // One byte past what is wanted, to tell a file that grew from one that fits.
    const wanted = Math.min(meta.size, limit) + 1;
    const bytes = Buffer.alloc(wanted);
    let filled = 0;
    while (filled < wanted) {
      const { bytesRead } = await file.read(bytes, filled, wanted - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return bytes.subarray(0, filled);
  } finally {
    await file.close();
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const smallText = async (path: string): Promise<string | null> => {
  try {
    return decoder.decode((await sourceBytes(path, SYMBOL_FILE_LIMIT, null)).subarray(0, SYMBOL_FILE_LIMIT));
  } catch {
    return null;
  }
};

const isFileSync = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** The folder (`""` or `dir/`) of the nearest `manifest` at or above `from`, within the root. */
function nearest(root: string, from: string, manifest: string, cache: Map<string, string | null>): string | null {
  let folder = parentOf(from);
  const visited: string[] = [];
  let found: string | null = null;
  for (;;) {
    const known = cache.get(folder);
    if (known !== undefined) {
      found = known;
      break;
    }
    visited.push(folder);
    const prefix = folder === "" ? "" : `${folder}/`;
    if (isFileSync(join(root, prefix, manifest))) {
      found = prefix;
      break;
    }
    if (folder === "") break;
    folder = parentOf(folder);
  }
  for (const seen of visited) cache.set(seen, found);
  return found;
}

/** The folder `crate::` paths start from: the `src/` beside the nearest `Cargo.toml`, or a binary's own folder under
 * `src/bin/`. Null outside a crate. */
function crateBase(root: string, from: string, cache: Map<string, string | null>): string | null {
  const manifest = nearest(root, from, "Cargo.toml", cache);
  if (manifest === null || !from.startsWith(`${manifest}src/`)) return null;
  const inside = from.slice(`${manifest}src/`.length);
  // Each file directly in src/bin, and each src/bin/<name>/main.rs, is its own crate. A root file's child modules sit
  // in its own folder, so that folder is the base.
  if (inside.startsWith("bin/")) {
    const [name, ...more] = inside.slice("bin/".length).split("/");
    return more.length > 0 ? `${manifest}src/bin/${name}/` : `${manifest}src/bin/`;
  }
  return `${manifest}src/`;
}

/** The module path a `go.mod` declares. */
async function goModule(root: string, folder: string): Promise<string | null> {
  const text = await smallText(join(root, folder, "go.mod"));
  const line = lines(text ?? "").map(trim).find((found) => found.startsWith("module "));
  return line?.slice("module ".length).trim().replace(/^"+|"+$/g, "") || null;
}

/** The folder `@/` points at, from the root tsconfig's `@/*` path when it is plain JSON. */
async function aliasBase(root: string): Promise<string | null> {
  const text = await smallText(join(root, "tsconfig.json"));
  if (text === null) return null;
  let options: { paths?: Record<string, unknown>; baseUrl?: unknown } | undefined;
  try {
    options = (JSON.parse(text) as { compilerOptions?: typeof options } | null)?.compilerOptions;
  } catch {
    return null;
  }
  const targets = options?.paths?.["@/*"];
  const target: unknown = Array.isArray(targets) ? targets[0] : undefined;
  if (typeof target !== "string" || !target.endsWith("*")) return null;
  const base = typeof options?.baseUrl === "string" ? options.baseUrl : ".";
  const parts = normalizeParts(`${base.replace(/\/+$/, "")}/${target.slice(0, -1).replace(/^(?:\.\/)+/, "")}`);
  if (parts === null) return null;
  return parts.length === 0 ? "" : `${parts.join("/")}/`;
}

interface Candidate {
  readonly family: Family;
  readonly from: string;
  readonly line: number;
  readonly specifier: string;
  readonly base: string | null;
}

/** Read the sources under `root` and what they define and import. */
export async function snapshot(root: string, signal?: AbortSignal): Promise<Scan> {
  const listing = await list(root, WALK_LIMIT, signal);
  const files = new Set<string>();
  const symbols: CodeSymbol[] = [];
  const candidates: Candidate[] = [];
  let truncated = listing.atLimit;
  let skipped = 0;
  let budget = BUDGET;
  const alias = await aliasBase(listing.root);
  const cargo = new Map<string, string | null>();
  const go = new Map<string, string | null>();
  const goModules = new Map<string, string>();
  const pause = pacer();
  const rootPrefix = listing.root.endsWith(sep) ? listing.root : `${listing.root}${sep}`;
  // When the caps cut the scan short, keep likely source roots rather than docs or examples.
  const paths = filesOf(listing.nodes)
    .map((path) => {
      const name = relativeTo(path, listing.root);
      return { path, name, rank: name.split("/").some((part) => SOURCE_DIRS.has(part)) ? 0 : 1 };
    })
    .sort((a, b) => a.rank - b.rank);
  for (const { path, name } of paths) {
    signal?.throwIfAborted();
    const extension = extname(path).slice(1);
    const family = familyOf(extension);
    if (family === null && !DEFINITIONS_ONLY.has(extension)) continue;
    if (
      [".min.js", ".min.mjs", ".bundle.js", ".chunk.js"].some((suffix) => name.endsWith(suffix)) ||
      name.split("/").some((part) => GENERATED_DIRS.has(part))
    ) {
      continue;
    }
    if (files.size >= FILE_LIMIT || budget === 0) {
      truncated = true;
      break;
    }
    const meta = Buffer.byteLength(name) > 512 || /\p{Cc}/u.test(name) ? null : await lstat(path).catch(() => null);
    if (
      !meta?.isFile() ||
      meta.size > SYMBOL_FILE_LIMIT ||
      !(await realpath(path).then((real) => real.startsWith(rootPrefix), () => false))
    ) {
      skipped++;
      continue;
    }
    const limit = Math.min(budget, SYMBOL_FILE_LIMIT);
    let text: string;
    let size: number;
    try {
      const bytes = await sourceBytes(path, limit, meta);
      text = decoder.decode(bytes);
      size = bytes.length;
    } catch {
      skipped++;
      continue;
    }
    budget = Math.max(0, budget - size);
    if (size > limit || text.includes("\0")) {
      skipped++;
      continue;
    }
    let base: string | null = null;
    if (family === "rust") base = crateBase(listing.root, name, cargo);
    else if (family === "go") {
      base = nearest(listing.root, name, "go.mod", go);
      if (base !== null && !goModules.has(base)) {
        const module = await goModule(listing.root, base);
        if (module !== null) goModules.set(base, module);
      }
    }
    const reader = new Reader();
    for (const [index, raw] of lines(text).entries()) {
      const line = index + 1;
      // Minified or generated lines produce junk definitions and cost the most to scan.
      if (raw.length > 682 && Buffer.byteLength(raw) > 2048) {
        reader.skip();
        continue;
      }
      const defined = definition(raw);
      if (defined && Buffer.byteLength(defined.name) <= 120 && !(defined.kind === "const" && /^\p{White_Space}/u.test(raw))) {
        if (symbols.length < SYMBOL_LIMIT) symbols.push({ name: defined.name, kind: defined.kind, path: name, line });
        else truncated = true;
      }
      if (family === null) continue;
      for (const specifier of reader.specifiers(family, trim(raw))) {
        if (Buffer.byteLength(specifier) > 256) continue;
        if (candidates.length < CANDIDATE_LIMIT) candidates.push({ family, from: name, line, specifier, base });
        else truncated = true;
      }
    }
    files.add(name);
    await pause();
  }
  // Resolve only against the files actually scanned. Never open a path taken from source text.
  const sorted = [...files].sort(byBytes);
  const resolver = new Resolver(sorted, alias, goModules);
  const imports: Edge[] = [];
  for (const { family, from, line, specifier, base } of candidates) {
    await pause();
    const to = resolver.resolve(family, from, specifier, base);
    if (to === null) continue;
    if (imports.length >= IMPORT_LIMIT) {
      truncated = true;
      break;
    }
    imports.push({ from, to, line, specifier });
  }
  return { files: sorted, symbols, imports, truncated, skipped };
}

/** At most two scans read source at once, whoever asks: the pane, a mapping, an export or an agent's tool. */
const scans = Semaphore.makeUnsafe(2);

const scanWire = (root: string): Effect.Effect<Architecture, Failure> =>
  scanning(async (signal) => indexed(await snapshot(root, signal)));

/** `files.architecture`, before the components are attached. The pane asks again rather than queue behind other scans.
 * `root` is one the access check accepted. */
export const scan = (root: string): Effect.Effect<Architecture, Failure> =>
  Semaphore.withPermitsIfAvailable(scans, 1)(scanWire(root)).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(failure("Two scans are running. Try again shortly.")),
        onSome: (map) => Effect.succeed(map),
      }),
    ),
  );

/** The scan, waiting for a free slot. */
export const scanThrottled = (root: string): Effect.Effect<Architecture, Failure> =>
  Semaphore.withPermit(scans)(scanWire(root));
