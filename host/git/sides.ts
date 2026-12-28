/** What one side of a file's change holds, and line endings. */
import type { FileDiff } from "@/protocol/FileDiff";

import { disk } from "../platform/disk.ts";
import { MAX_TEXT } from "./status.ts";

const { lstat, readFile, readlink } = disk.promises;

export type Side =
  /** Not there on this side: the file was added or deleted. */
  | { readonly kind: "missing" }
  /** Binary, or too large to send. */
  | { readonly kind: "binary" }
  | { readonly kind: "text"; readonly text: string };

export const MISSING: Side = { kind: "missing" };
export const BINARY: Side = { kind: "binary" };

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function readText(bytes: Buffer): Side {
  if (bytes.length > MAX_TEXT || bytes.includes(0)) return BINARY;
  try {
    return { kind: "text", text: decoder.decode(bytes) };
  } catch {
    return BINARY;
  }
}

/** A file as git would store it: a link is the path it points to, never what that path holds. */
export async function worktreeSide(path: string): Promise<Side> {
  try {
    const meta = await lstat(path);
    if (meta.isSymbolicLink()) return { kind: "text", text: await readlink(path) };
    if (!meta.isFile()) return MISSING;
    return meta.size > MAX_TEXT ? BINARY : readText(await readFile(path));
  } catch {
    return MISSING;
  }
}

export function fileDiff(path: string, oldPath: string | null, old: Side, next: Side): FileDiff {
  const binary = old.kind === "binary" || next.kind === "binary";
  // Text only when neither side is binary: a client shows those two files themselves.
  const text = (side: Side) => (!binary && side.kind === "text" ? side.text : null);
  return { path, oldPath, old: text(old), new: text(next), binary };
}

export function lf(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

export function allCrlf(text: string): boolean {
  const count = (part: string) => text.split(part).length - 1;
  return text.includes("\n") && count("\r\n") === count("\n");
}

/** Whether two texts are the same but for their line endings. */
export function sameText(a: string | null, b: string | null): boolean {
  return a === b || (a !== null && b !== null && lf(a) === lf(b));
}
