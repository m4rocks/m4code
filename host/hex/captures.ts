/**
 * What Hex, the dictation and screen annotation app, leaves on disk: where its captures are and what one says. Only a
 * missing file means "not there"; any other failed read throws, so the caller tries again instead of guessing.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { at, text } from "../base/json.ts";
import { MAX_ATTACHMENT } from "../core/attachments.ts";

type Env = Readonly<Record<string, string | undefined>>;

const SUFFIX = ".hexannotation";
const SHEETS = [["contact-sheet.webp", "image/webp"], ["contact-sheet.png", "image/png"]] as const;

/** The folder Hex keeps its settings in. */
export function supportFolder(env: Env = process.env, platform = process.platform): string {
  if (env.HEX_APPLICATION_SUPPORT_DIR) return env.HEX_APPLICATION_SUPPORT_DIR;
  if (platform === "win32") return join(env.APPDATA || join(homedir(), "AppData", "Roaming"), "hex");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "hex");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "hex");
}

export const hexInstalled = (env: Env = process.env): boolean => existsSync(join(supportFolder(env), "settings.json"));

/** Where Hex writes its captures: the folder the user chose there, or its default. */
export async function capturesFolder(env: Env = process.env, platform = process.platform): Promise<string> {
  const support = supportFolder(env, platform);
  const saved = await optional(readFile(join(support, "settings.json"), "utf8"));
  // A half-written file throws: taking the default for it would look like the user had moved the folder.
  const chosen = saved === null ? null : text(at(at(JSON.parse(withoutBom(saved)), "capture"), "folder"));
  if (chosen !== null) {
    const folder = /^~($|[\\/])/.test(chosen) ? join(homedir(), chosen.slice(1)) : chosen;
    if (isAbsolute(folder)) return folder;
  }
  if (platform === "win32" && !env.HEX_APPLICATION_SUPPORT_DIR) {
    return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "hex", "annotations");
  }
  return join(support, "annotations");
}

/** The names of the finished captures in `folder` that `known` does not hold, oldest first. */
export async function newCaptures(folder: string, known: ReadonlySet<string>): Promise<string[]> {
  const entries = (await optional(readdir(folder, { withFileTypes: true }))) ?? [];
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(SUFFIX) || known.has(entry.name)) continue;
    if (await finished(join(folder, entry.name))) found.push(entry.name);
  }
  // Names begin with the time of the capture in milliseconds.
  return found.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10) || a.localeCompare(b));
}

export interface Capture {
  /** What Hex says of it: the words, clicks and marks. */
  readonly text: string;
  /** Every key frame in one picture, when Hex made one that can be attached. */
  readonly image: { readonly name: string; readonly mime: string; readonly bytes: Buffer } | null;
}

/** Null when the capture is gone. */
export async function readCapture(path: string): Promise<Capture | null> {
  const summary = withoutBom((await optional(readFile(join(path, "summary.md"), "utf8"))) ?? "").trim();
  let image: Capture["image"] = null;
  for (const [name, mime] of SHEETS) {
    const file = join(path, name);
    const info = await optional(stat(file));
    if (info === null || !info.isFile() || info.size === 0 || info.size > MAX_ATTACHMENT) continue;
    const bytes = await optional(readFile(file));
    if (bytes === null) continue;
    image = { name, mime, bytes };
    break;
  }
  // Asked last: a capture deleted while it was read must not go out as an empty one.
  if (!(await finished(path))) return null;
  return { text: summary === "" ? `[hex-annotate · ${path}]` : summary, image };
}

/** `annotation.json` is published last, so it says the capture is complete. */
const finished = async (path: string): Promise<boolean> => (await optional(stat(join(path, "annotation.json")))) !== null;

const withoutBom = (words: string): string => words.replace(/^\uFEFF/, "");

const optional = <T>(read: Promise<T>): Promise<T | null> =>
  read.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
