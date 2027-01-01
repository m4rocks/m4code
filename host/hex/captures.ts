/**
 * What Hex, the dictation and screen annotation app, leaves on disk: where its captures are and what one says. Only a
 * missing file means "not there"; any other failed read throws, so the caller tries again instead of guessing.
 */
import { constants, existsSync } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { at, text } from "../base/json.ts";
import { MAX_ATTACHMENT } from "../core/attachments.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** The time of the capture in milliseconds, then a random part. */
const NAME = /^\d+-[0-9a-f]+\.hexannotation$/i;
const MAX_SUMMARY = 1024 * 1024;
const SHEETS = [["contact-sheet.webp", "image/webp"], ["contact-sheet.png", "image/png"]] as const;

/** The folder Hex keeps its settings in. */
export function supportFolder(env: Env = process.env, platform = process.platform): string {
  if (env.HEX_APPLICATION_SUPPORT_DIR) return env.HEX_APPLICATION_SUPPORT_DIR;
  if (platform === "win32") return join(env.APPDATA || join(homedir(), "AppData", "Roaming"), "hex");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "hex");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "hex");
}

export const hexInstalled = (env: Env = process.env): boolean => existsSync(join(supportFolder(env), "settings.json"));

/** Where Hex writes its captures: the folder the user chose there, or its default. Null while Hex is not installed. */
export async function capturesFolder(env: Env = process.env, platform = process.platform): Promise<string | null> {
  const support = supportFolder(env, platform);
  const saved = await optional(readFile(join(support, "settings.json"), "utf8"));
  // A half-written file throws: taking the default for it would look like the user had moved the folder.
  if (saved === null) return null;
  const chosen = text(at(at(JSON.parse(withoutBom(saved)), "capture"), "folder"));
  if (chosen !== null) {
    const folder = /^~($|[\\/])/.test(chosen) ? join(homedir(), chosen.slice(1)) : chosen;
    if (isAbsolute(folder)) return folder;
  }
  if (platform === "win32" && !env.HEX_APPLICATION_SUPPORT_DIR) {
    return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "hex", "annotations");
  }
  return join(support, "annotations");
}

export interface Found {
  readonly name: string;
  /** When Hex finished it, or null when that cannot be read now. */
  readonly finishedAt: number | null;
}

/** The finished captures in `folder` that `known` does not hold, oldest first. Null when there is no such folder. */
export async function newCaptures(folder: string, known: ReadonlySet<string>): Promise<Found[] | null> {
  const entries = await optional(readdir(folder, { withFileTypes: true }));
  if (entries === null) return null;
  const found: Found[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !NAME.test(entry.name) || known.has(entry.name)) continue;
    try {
      const finishedAt = await finished(join(folder, entry.name));
      if (finishedAt !== null) found.push({ name: entry.name, finishedAt });
    } catch {
      // One that cannot be read must not hide the others.
      found.push({ name: entry.name, finishedAt: null });
    }
  }
  return found.sort((a, b) => Number.parseInt(a.name, 10) - Number.parseInt(b.name, 10) || a.name.localeCompare(b.name));
}

export interface Capture {
  /** What Hex says of it: the words, clicks and marks. */
  readonly text: string;
  /** Every key frame in one picture, when Hex made one that can be attached. */
  readonly image: { readonly name: string; readonly mime: string; readonly bytes: Buffer } | null;
}

/** Null when the capture is gone. */
export async function readCapture(path: string): Promise<Capture | null> {
  const words = await plainFile(join(path, "summary.md"), MAX_SUMMARY);
  if (words === "unfit") throw new Error("its summary cannot be sent");
  const summary = withoutBom(words?.toString("utf8") ?? "").trim();
  let image: Capture["image"] = null;
  for (const [name, mime] of SHEETS) {
    const bytes = await plainFile(join(path, name), MAX_ATTACHMENT);
    if (bytes === null || bytes === "unfit" || bytes.length === 0) continue;
    image = { name, mime, bytes };
    break;
  }
  // Asked last: a capture deleted while it was read must not go out as an empty one.
  if ((await finished(path)) === null) return null;
  return { text: summary === "" ? `[hex-annotate · ${path}]` : summary, image };
}

/** When the capture was complete, or null while it is not: `annotation.json` is published last. */
async function finished(path: string): Promise<number | null> {
  const info = await optional(lstat(join(path, "annotation.json")));
  return info?.isFile() ? info.mtimeMs : null;
}

/** What a file holds, or null when there is none. Unfit is one over `limit`, or not a plain file: Hex writes nothing
 * else, and a link could name any file on the computer. */
async function plainFile(path: string, limit: number): Promise<Buffer | "unfit" | null> {
  const seen = await optional(lstat(path));
  if (seen === null) return null;
  if (!seen.isFile()) return "unfit";
  const file = await optional(open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
  if (file === null) return null;
  try {
    // The opened file is the one asked about, as another may have taken its place.
    const info = await file.stat();
    if (!info.isFile() || info.ino !== seen.ino || info.size > limit) return "unfit";
    const bytes = Buffer.alloc(info.size);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return bytes.subarray(0, filled);
  } finally {
    await file.close();
  }
}

const withoutBom = (words: string): string => words.replace(/^\uFEFF/, "");

const optional = <T>(read: Promise<T>): Promise<T | null> =>
  read.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
