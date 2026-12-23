/** Scripts m4code ships and runs as files, such as Claude's Node helper. */
import { readFileSync } from "node:fs";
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

/**
 * Write a bundled script into a content-hashed folder inside `dataDir`, leaving matching files untouched so dev and
 * release builds never overwrite each other. Returns the script's path.
 */
export function installBundledScript(dataDir: string, prefix: string, source: string): string {
  const path = join(dataDir, hashedFolderName(prefix, source), "helper.mjs");
  try {
    if (readFileSync(path, "utf8") === source) return path;
  } catch {
    // Missing or unreadable: write fresh below.
  }
  writeAtomic(path, source);
  return path;
}
