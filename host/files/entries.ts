/** `fs.browse` and the `files.*` calls that list, read and change single files and folders. */
import { randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

import { Effect } from "effect";

import type { DirEntry } from "@/protocol/DirEntry";

import { messageOf, refuse, RpcError } from "../base/errors.ts";
import { foldersFirst } from "../files.ts";
import { discover } from "../git/repository.ts";
import { disk } from "../platform/disk.ts";
import { linkDir, removeDirLink } from "../platform/links.ts";
import { isSameOrUnder, pathKey } from "../platform/paths.ts";
import { type Access, canonical, guarded, guardedEntry, home } from "./access.ts";
import { ignoreRules } from "./ignore.ts";

const { statSync } = disk;
const {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} = disk.promises;

/** The most text `files.read` hands back. A larger file is reported with no text, so a client never waits on it. */
const MAX_TEXT = 5 * 1024 * 1024;

/** How far into a file `files.read` looks for a NUL byte. */
const SNIFF = 8 * 1024;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Filesystem work whose refusals are its own and whose other errors say what was being done. */
const io = <A>(what: string, work: () => Promise<A>): Effect.Effect<A, RpcError> =>
  Effect.tryPromise({
    try: work,
    catch: (error) => (error instanceof RpcError ? error : refuse("failed", `${what}: ${messageOf(error)}`)),
  });

/** A folder's entries, folders first and then by name. Dot-files stay when `keepHidden`, as a project listing keeps
 * `.gitignore`; the picker's home listing leaves them out. `.git` never appears. What the repository at `workdir`
 * ignores is still listed, marked `ignored`, so the editor can grey it out. */
async function level(folder: string, keepHidden: boolean, workdir: string | null): Promise<DirEntry[]> {
  const meta = await stat(folder).catch(() => null);
  if (!meta?.isDirectory()) {
    throw meta ? refuse("bad_request", "That is a file, not a folder.") : refuse("not_found", "That folder does not exist.");
  }
  const read: Dirent[] = await readdir(folder, { withFileTypes: true });
  const kept = read.filter((entry) => entry.name !== ".git" && (keepHidden || !entry.name.startsWith(".")));
  const paths = kept.map((entry) => join(folder, entry.name));
  let ignored: boolean[] = [];
  if (workdir !== null && kept.length > 0) {
    const rules = ignoreRules(workdir);
    try {
      ignored = await rules.hidden(paths);
    } finally {
      await rules.close();
    }
  }
  const entries = kept.map((entry, i) => ({
    name: entry.name,
    path: paths[i] as string,
    dir: entry.isDirectory(),
    ignored: ignored[i] ?? false,
  }));
  return foldersFirst(entries, (entry) => entry.dir, (entry) => entry.name);
}

const listing = (folder: string, keepHidden: boolean, workdir: string | null) =>
  io("Could not list that folder", () => level(folder, keepHidden, workdir));

/** `fs.browse`: the folder picker's way around the user's home. The parent is null at home because that is as far up
 * as a client may go. */
export const browse = (
  access: Access,
  asked: string | null,
  homeFolder: string = home(),
): Effect.Effect<{ path: string; parent: string | null; entries: DirEntry[] }, RpcError> =>
  Effect.gen(function* () {
    const path = asked === null ? homeFolder : yield* guarded(access, asked);
    if (!isSameOrUnder(path, homeFolder)) return yield* refuse("forbidden", "That folder is outside your home.");
    const entries = yield* listing(path, false, null);
    return { path, parent: pathKey(path) === pathKey(homeFolder) ? null : dirname(path), entries };
  });

/** `files.list`: one level of a folder in the project at `root`. */
export const listFolder = (access: Access, root: string, path: string | null): Effect.Effect<DirEntry[], RpcError> =>
  Effect.gen(function* () {
    const top = yield* guarded(access, root);
    const folder = path === null ? top : yield* guarded(access, path);
    if (!isSameOrUnder(folder, top)) return yield* refuse("forbidden", "That folder is not in this project.");
    return yield* listing(folder, true, discover(folder)?.workdir ?? null);
  });

export interface FileContent {
  readonly text: string | null;
  readonly binary: boolean;
  readonly size: number;
}

/** A file is binary when its first `SNIFF` bytes hold a NUL or its text is not UTF-8; `text` is null for a binary file
 * and for one over `MAX_TEXT`, which is read only far enough to look for a NUL. */
export const readFile = (path: string): Effect.Effect<FileContent, RpcError> =>
  io("Could not read that file", async () => {
    const meta = await stat(path).catch(() => null);
    if (!meta) throw refuse("not_found", "There is no such file.");
    if (meta.isDirectory()) throw refuse("bad_request", "That is a folder, not a file.");
    if (!meta.isFile()) throw refuse("bad_request", "That is not a regular file.");
    const size = meta.size;
    const file = await open(path, "r");
    try {
      const head = Buffer.alloc(SNIFF);
      let filled = 0;
      for (let read = 1; read > 0 && filled < SNIFF; filled += read) {
        read = (await file.read(head, filled, SNIFF - filled, filled)).bytesRead;
      }
      const start = head.subarray(0, filled);
      if (start.includes(0)) return { text: null, binary: true, size };
      if (size > MAX_TEXT) return { text: null, binary: false, size };
      const chunks = [start];
      let at = filled;
      for (;;) {
        const chunk = Buffer.alloc(64 * 1024);
        const { bytesRead } = await file.read(chunk, 0, chunk.length, at);
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        at += bytesRead;
      }
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
        return { text, binary: false, size };
      } catch {
        return { text: null, binary: true, size };
      }
    } finally {
      await file.close();
    }
  });

export const readFileText = (path: string): Effect.Effect<string | null, RpcError> =>
  Effect.map(readFile(path), (found) => found.text);

const nameOf = (path: string) => basename(path) || "file";

/** Write a file that must not be there yet; the system refuses it when something else has put one there. */
export const createWith = (path: string, text: string): Effect.Effect<void, RpcError> =>
  io(`Could not write ${nameOf(path)}`, async () => {
    try {
      await writeFile(path, text, { flag: "wx" });
    } catch (error) {
      if (codeOf(error) === "EEXIST") throw refuse("conflict", "This file was written again since it was deleted.");
      throw error;
    }
  });

/** Write `text` over `path` without ever leaving half a file behind: the text goes to a temporary file beside it, which
 * is then renamed over the file. A missing folder is refused rather than created, so a mistyped path cannot plant a
 * tree of empty folders. */
export const writeAtomic = (path: string, text: string): Effect.Effect<void, RpcError> =>
  io(`Could not write ${nameOf(path)}`, async () => {
    const folder = dirname(path);
    if (folder === path) throw refuse("bad_request", "That path has no folder to write in.");
    if (!(await stat(folder).then((meta) => meta.isDirectory(), () => false))) {
      throw refuse("not_found", "That folder does not exist.");
    }
    const temp = join(folder, `.${nameOf(path)}.${randomUUID()}.tmp`);
    await writeFile(temp, text);
    // A script keeps the bit that makes it runnable.
    const meta = await stat(path).catch(() => null);
    if (meta) await chmod(temp, meta.mode).catch(() => undefined);
    try {
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  });

/** `files.write`. `expected` is what the file held when the editor read it: saving over anything newer would undo it
 * unseen. `absent` puts a deleted file back, and so refuses one that something else has put there since. */
export const writeText = (
  access: Access,
  request: { readonly path: string; readonly text: string; readonly expected?: string | null; readonly absent?: boolean },
): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const path = yield* guarded(access, request.path);
    if (request.absent) return yield* createWith(path, request.text);
    if (request.expected !== undefined && request.expected !== null) {
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
        return yield* refuse("conflict", "This file was deleted since you opened it.");
      }
      if ((yield* readFileText(path)) !== request.expected) {
        return yield* refuse("conflict", "This file changed on disk since you opened it.");
      }
    }
    yield* writeAtomic(path, request.text);
  });

const taken = (path: string) => refuse("conflict", `${path} already exists.`);

async function existing(path: string): Promise<Stats> {
  const meta = await lstat(path).catch(() => null);
  if (!meta) throw refuse("not_found", `${path} does not exist.`);
  return meta;
}

const occupied = (path: string) => lstat(path).then(() => true, () => false);

/** `files.create`: an empty file, or a folder when `dir`. Never over something already there. */
export const createEntry = (access: Access, asked: string, dir: boolean): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const path = yield* guardedEntry(access, asked);
    yield* io(`Could not create the ${dir ? "folder" : "file"}`, async () => {
      try {
        if (dir) await mkdir(path);
        else await writeFile(path, "", { flag: "wx" });
      } catch (error) {
        if (codeOf(error) === "EEXIST") throw taken(path);
        throw error;
      }
    });
  });

/** Whether `to` is `from` with other capitals, on a disk that takes both for one file. The folder's own listing tells
 * that from a second file under the new name, which a rename would replace. */
async function onlyCaseDiffers(from: string, to: string): Promise<boolean> {
  const [folder, old, next] = [dirname(from), basename(from), basename(to)];
  if (dirname(to) !== folder || old === next || old.toLowerCase() !== next.toLowerCase()) return false;
  return readdir(folder).then((names) => !names.includes(next), () => false);
}

function isProtectedRoot(access: Access, path: string): boolean {
  const roots = access.roots().flatMap((root) => [canonical(root) ?? root, root]);
  return roots.some((root) => isSameOrUnder(root, path));
}

/** `files.rename`: move a file or folder to a name that is free, which is also how a cut is pasted. */
export const renameEntry = (access: Access, askedFrom: string, askedTo: string): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const from = yield* guardedEntry(access, askedFrom);
    const to = yield* guardedEntry(access, askedTo);
    if (isProtectedRoot(access, from)) {
      return yield* refuse("forbidden", "That folder holds a project or m4code's own data, so it is not moved.");
    }
    yield* io("Could not move it", async () => {
      await existing(from);
      const recased = await onlyCaseDiffers(from, to);
      if (!recased && (await occupied(to))) throw taken(to);
      if (!recased && isSameOrUnder(to, from)) throw refuse("bad_request", "A folder cannot move into itself.");
      await rename(from, to);
    });
  });

/** The first of `name`, `name copy`, `name copy 2`… that is free in `folder`, a file's extension kept at the end. */
async function freeName(folder: string, name: string, dir: boolean): Promise<string> {
  if (!(await occupied(join(folder, name)))) return join(folder, name);
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 && !dir ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const path = join(folder, n === 1 ? `${stem} copy${extension}` : `${stem} copy ${n}${extension}`);
    if (!(await occupied(path))) return path;
  }
}

async function copyLink(from: string, to: string): Promise<void> {
  const target = await readlink(from);
  if (process.platform !== "win32") return symlink(target, to);
  // A folder's link is made as a junction, which unlike a symlink takes no admin rights or Developer Mode.
  const folder = await stat(from).then((meta) => meta.isDirectory(), () => false);
  if (folder) return linkDir(await realpath(from), to);
  return symlink(target, to, "file");
}

async function copyTree(from: string, to: string): Promise<void> {
  const meta = await lstat(from);
  if (meta.isDirectory()) {
    await mkdir(to);
    for (const name of await readdir(from)) await copyTree(join(from, name), join(to, name));
  } else if (meta.isSymbolicLink()) {
    // A link is copied as a link: following it would bring a file from outside the project into it.
    await copyLink(from, to);
  } else {
    await copyFile(from, to);
  }
}

/** Remove a file, a folder and what is in it, or a link and never what it points at. */
async function removeTree(path: string): Promise<void> {
  const meta = await lstat(path);
  if (meta.isSymbolicLink()) removeDirLink(path);
  else await rm(path, { recursive: meta.isDirectory() });
}

/** `files.copy`: copy a file or folder into `into`, under a free name; answers the copy's path. */
export const copyInto = (access: Access, askedFrom: string, askedInto: string): Effect.Effect<string, RpcError> =>
  Effect.gen(function* () {
    const from = yield* guardedEntry(access, askedFrom);
    const into = yield* guarded(access, askedInto);
    return yield* io("Could not copy it", async () => {
      const dir = (await existing(from)).isDirectory();
      if (isSameOrUnder(into, from)) throw refuse("bad_request", "A folder cannot be copied into itself.");
      const to = await freeName(into, basename(from), dir);
      try {
        await copyTree(from, to);
      } catch (error) {
        // Half a copy looks like a whole one in the tree. One that something else made first is not ours to remove.
        if (codeOf(error) !== "EEXIST") await removeTree(to).catch(() => undefined);
        throw error;
      }
      return to;
    });
  });

/** `files.delete`: remove a file, or a folder and everything in it. A root the host guards by (home, the data folder, a
 * project) is never one of them. */
export const deleteEntry = (access: Access, asked: string): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const path = yield* guardedEntry(access, asked);
    if (isProtectedRoot(access, path)) {
      return yield* refuse("forbidden", "That folder holds a project or m4code's own data, so it is not deleted.");
    }
    yield* io("Could not delete it", async () => {
      await existing(path);
      await removeTree(path);
    });
  });
