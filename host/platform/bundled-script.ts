/** Scripts m4code ships and runs as files, such as Claude's Node helper. */
import { readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { writeAtomic } from "../datadir.ts";

/** Content-addressed folder name (64-bit FNV-1a, so it stays the folder earlier releases wrote). */
function hashedFolderName(prefix: string, source: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(source, "utf8")) {
    hash = ((hash ^ BigInt(byte)) * 0x0100000001b3n) & 0xffffffffffffffffn;
  }
  return `${prefix}-${hash.toString(16).padStart(16, "0")}`;
}

/** How long a helper folder may sit unused before another install removes it: a week marks a version nobody runs. */
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Removes this prefix's helper folders unused for `STALE_MS`, keeping `name`. Never throws: cleanup must not break an
 * install. A folder in use is marked at every install, and an install rewrites a missing helper, so removing a stale
 * one cannot break a run that is about to start — at worst the next install writes it again.
 */
function removeStale(dataDir: string, prefix: string, name: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dataDir);
  } catch {
    return;
  }
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[0-9a-f]{16}$`);
  for (const entry of entries) {
    if (entry === name || !pattern.test(entry)) continue;
    const folder = join(dataDir, entry);
    try {
      const meta = statSync(folder);
      if (!meta.isDirectory() || Date.now() - meta.mtimeMs < STALE_MS) continue;
      rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Gone already, or held open by another process: the next install tries again.
    }
  }
}

/**
 * Write a bundled script into a content-hashed folder inside `dataDir`, leaving a matching file untouched so dev and
 * release builds never overwrite each other, and dropping this prefix's folders no install has used for a week, so old
 * versions do not accumulate. Returns the script's path.
 */
export function installBundledScript(dataDir: string, prefix: string, source: string): string {
  const name = hashedFolderName(prefix, source);
  const folder = join(dataDir, name);
  const path = join(folder, "helper.mjs");
  let same = false;
  try {
    same = readFileSync(path, "utf8") === source;
  } catch {
    // Missing or unreadable: write fresh below.
  }
  if (!same) writeAtomic(path, source);
  // The folder's mtime is the last-used mark removeStale reads; the helper file itself stays untouched when it matches.
  const now = new Date();
  try {
    utimesSync(folder, now, now);
  } catch {
    // A folder that cannot be marked is removed later anyway; the install must not fail over the mark.
  }
  removeStale(dataDir, prefix, name);
  return path;
}
