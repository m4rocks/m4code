/** The project tree walk and fuzzy path ranking for quick open and `@` file search. */
import type { Dirent } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import { type IgnoreRules, ignoreRules } from "./files/ignore.ts";
import { byBytes } from "./git/order.ts";
import { discover, openRepository } from "./git/repository.ts";

export interface Node {
  readonly path: string;
  readonly name: string;
  readonly children: readonly Node[] | null;
}

export interface Listing {
  readonly root: string;
  readonly nodes: readonly Node[];
  readonly atLimit: boolean;
}

/** Folders first, then by name with case folded, so `a` and `A` stay together. */
export function foldersFirst<T>(entries: readonly T[], isFolder: (entry: T) => boolean, name: (entry: T) => string): T[] {
  return entries
    .map((entry) => ({ entry, rank: isFolder(entry) ? 0 : 1, key: name(entry).toLowerCase() }))
    .sort((a, b) => a.rank - b.rank || byBytes(a.key, b.key))
    .map(({ entry }) => entry);
}

interface CachedListing {
  readonly listing: Listing;
  readonly limit: number;
  readonly at: number;
}

const LIST_CACHE_TTL_MS = 15_000;
const LIST_CACHE_MAX = 16;
const listCache = new Map<string, CachedListing>();

/** Drop cached project listings under `root` when files change on disk. */
export function invalidateListing(root: string): void {
  const norm = root.toLowerCase();
  for (const key of listCache.keys()) {
    if (key.toLowerCase() === norm || key.toLowerCase().startsWith(`${norm}/`) || key.toLowerCase().startsWith(`${norm}\\`)) {
      listCache.delete(key);
    }
  }
}

/** List `root`, at most `limit` entries, skipping `.git` and git-ignored paths (including nested repos). */
export async function list(root: string, limit: number, signal?: AbortSignal): Promise<Listing> {
  const real = await realpath(root).catch(() => root);
  const now = Date.now();
  const hit = listCache.get(real);
  if (hit !== undefined && now - hit.at < LIST_CACHE_TTL_MS && (hit.limit === limit || (!hit.listing.atLimit && limit >= hit.limit))) {
    return hit.listing;
  }
  const repositories = new Map<string, IgnoreRules>();
  const rulesFor = (workdir: string) => {
    const rules = repositories.get(workdir) ?? ignoreRules(workdir);
    repositories.set(workdir, rules);
    return rules;
  };
  let budget = limit;

  const walk = async (folder: string, outer: IgnoreRules | null, nested: boolean): Promise<Node[]> => {
    signal?.throwIfAborted();
    const read: Dirent[] = await readdir(folder, { withFileTypes: true }).catch(() => []);
    // A repository inside the tree brings its own rules. Only a folder holding `.git` is looked at for one.
    const inner = nested && read.some((entry) => entry.name === ".git") && openRepository(folder)?.workdir === folder;
    const rules = inner ? rulesFor(folder) : outer;
    let entries = read
      .filter((entry) => entry.name !== ".git")
      .map((entry) => ({ path: join(folder, entry.name), name: entry.name, isFolder: entry.isDirectory() }));
    if (rules && entries.length > 0) {
      const hidden = await rules.hidden(entries.map((entry) => entry.path));
      entries = entries.filter((_, i) => !hidden[i]);
    }
    const nodes: Node[] = [];
    for (const { path, name, isFolder } of foldersFirst(entries, (e) => e.isFolder, (e) => e.name)) {
      if (budget === 0) break;
      budget--;
      if (!isFolder) {
        nodes.push({ path, name, children: null });
        continue;
      }
      nodes.push({ path, name, children: await walk(path, rules, true) });
    }
    return nodes;
  };

  try {
    const outer = discover(real)?.workdir;
    const nodes = await walk(real, outer ? rulesFor(outer) : null, false);
    const listing: Listing = { root: real, nodes, atLimit: budget === 0 };
    if (!signal?.aborted) {
      if (listCache.size >= LIST_CACHE_MAX) {
        const oldest = listCache.keys().next().value;
        if (oldest !== undefined) listCache.delete(oldest);
      }
      listCache.set(real, { listing, limit, at: Date.now() });
    }
    return listing;
  } finally {
    await Promise.all([...repositories.values()].map((rules) => rules.close()));
  }
}

export function filesOf(nodes: readonly Node[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.children) filesOf(node.children, out);
    else out.push(node.path);
  }
  return out;
}

/** Fuzzy-rank relative `/`-separated paths against `query`, returning up to `limit` indices. */
export function rankPaths(query: string, paths: readonly string[], limit: number): number[] {
  const wanted = Array.from(query.toLowerCase()).filter((c) => !/\p{White_Space}/u.test(c));
  const scored: { score: number; length: number; at: number }[] = [];
  paths.forEach((path, at) => {
    const score = fuzzyScore(wanted, path);
    if (score !== null) scored.push({ score, length: Buffer.byteLength(path), at });
  });
  scored.sort((a, b) => b.score - a.score || a.length - b.length || a.at - b.at);
  return scored.slice(0, limit).map(({ at }) => at);
}

function fuzzyScore(query: readonly string[], path: string): number | null {
  const text = path.toLowerCase();
  // By character, which is the string itself while no character takes two code units.
  const lower: string | string[] = /[\ud800-\udfff]/.test(text) ? Array.from(text) : text;
  const nameStart = lower.lastIndexOf("/") + 1;
  let score = 0;
  let at = 0;
  let previous = -2;
  for (const q of query) {
    const found = lower.indexOf(q, at);
    if (found < 0) return null;
    score += 1 + (found >= nameStart ? 4 : 0) + (previous + 1 === found ? 3 : 0);
    previous = found;
    at = found + 1;
  }
  return score;
}
