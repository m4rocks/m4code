/**
 * Puts a downloaded app bundle where the running one is, as Tauri's updater does: unpacked on the same volume, swapped
 * in one step where the file system can, else moved with the old one put back on failure, and with an administrator's
 * permission where the folder needs it.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";

import { log } from "../../host/logging.ts";

const { access, chmod, lstat, mkdtemp, readdir, rename, writeFile } = nodeFs;

/** Electron's `fs` reads an `.asar` as a folder, so removing an app with it fails. Its `original-fs` does not; plain
 * Node, where the tests run, has only the one. */
const { rm } = process.versions["electron"]
  ? (createRequire(import.meta.url)("original-fs") as { promises: typeof nodeFs }).promises
  : nodeFs;

export type Run = (program: string, args: readonly string[]) => Promise<string>;

const run: Run = async (program, args) => (await promisify(execFile)(program, [...args])).stdout;

/** `renamex_np` with `RENAME_SWAP`, which ships with every macOS through `osascript`. */
const SWAP_SCRIPT = `function run(argv) {
  ObjC.import("stdio");
  return $.renamex_np(argv[0], argv[1], 2) === 0 ? "swapped" : "failed";
}`;

export const shQuote = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;
const appleString = (text: string): string => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * The same swap, or moves, as a shell command for an administrator. The moves only run once the swap is known not to
 * have happened, since after a swap they would put the previous app back.
 */
export function privilegedCommand(target: string, staged: string, backup: string): string {
  const [swap, t, s, b] = [SWAP_SCRIPT, target, staged, backup].map(shQuote) as [string, string, string, string];
  return `case "$(/usr/bin/osascript -l JavaScript -e ${swap} ${s} ${t} 2>/dev/null)" in swapped) rm -rf ${s};; failed) mv -f ${t} ${b} && { mv -f ${s} ${t} || { mv -f ${b} ${t}; exit 1; }; } && rm -rf ${b};; *) exit 1;; esac`;
}

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

const denied = (error: unknown): boolean => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Move `staged` to `target`, keeping what was there in `backup` until it worked, and putting it back when it did not. */
export async function replaceBundle(target: string, staged: string, backup: string, move: typeof rename = rename): Promise<void> {
  await move(target, backup);
  try {
    await move(staged, target);
  } catch (error) {
    await move(backup, target).catch(() => undefined);
    throw error;
  }
}

/**
 * Where the previous app is after a failed install that did not put it back: moved beside where it was, or to the home
 * folder, since the temporary folder it is in is emptied by the system. Null when nothing was lost.
 */
export async function keepPrevious(target: string, backup: string, fallback: string = homedir()): Promise<string | null> {
  if ((await exists(target)) || !(await exists(backup))) return null;
  const name = `${basename(target, extname(target))} (previous version)${extname(target)}`;
  for (const folder of [dirname(target), fallback]) {
    const kept = join(folder, name);
    // A rename replaces an empty folder, so never onto anything that is there.
    if (await exists(kept)) continue;
    try {
      await rename(backup, kept);
      return kept;
    } catch {
      // Try the next place.
    }
  }
  return backup;
}

/** The staging folder has to be on the app's volume, since the app is moved with renames. */
async function stagingRoot(target: string): Promise<string> {
  const volume = (await lstat(target)).dev;
  for (const folder of [tmpdir(), dirname(target)]) {
    if ((await lstat(folder).catch(() => null))?.dev === volume) return folder;
  }
  throw new Error("The update cannot be unpacked on the volume m4code is on. Move m4code to Applications and try again.");
}

/** The `.app` folder the running program is in. */
export function bundleOf(executable: string): string {
  const found = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable);
  if (found === null) throw new Error("m4code is not running from an app bundle, so it cannot replace itself.");
  if (found[1]!.includes("/AppTranslocation/")) throw new Error("Move m4code to Applications, open it from there, and update again.");
  return found[1]!;
}

/** Replace the bundle at `target` with the one in `archive`, an `.app.tar.gz` whose signature has been checked. */
export async function installMac(archive: Buffer, target: string, execute: Run = run): Promise<void> {
  const root = await stagingRoot(target);
  const work = await mkdtemp(join(root, "m4code-update-"));
  let keep = false;
  try {
    const packed = join(work, "update.app.tar.gz");
    await writeFile(packed, archive);
    await execute("/usr/bin/tar", ["-xzf", packed, "-C", work]);
    const apps = (await readdir(work)).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) throw new Error("The update does not hold one app.");
    const staged = join(work, apps[0]!);
    // A bundle that was damaged on the way, or not signed at all, would not open again.
    await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", staged]);
    await chmod(staged, 0o755);
    const backup = join(work, "previous.app");
    try {
      await access(dirname(target), constants.W_OK);
      const swapped = (await execute("/usr/bin/osascript", ["-l", "JavaScript", "-e", SWAP_SCRIPT, staged, target])).trim();
      if (swapped !== "swapped") await replaceBundle(target, staged, backup);
    } catch (error) {
      if (!denied(error)) throw error;
      const script = `do shell script ${appleString(privilegedCommand(target, staged, backup))} with administrator privileges`;
      try {
        await execute("/usr/bin/osascript", ["-e", script]);
      } catch (adminError) {
        if (/\(-128\)|User canceled/i.test(adminError instanceof Error ? adminError.message : String(adminError))) {
          throw new Error("Update cancelled.", { cause: adminError });
        }
        throw adminError;
      }
    }
    await execute("/usr/bin/touch", [target]).catch(() => "");
  } catch (error) {
    const kept = await keepPrevious(target, join(work, "previous.app"));
    if (kept !== null) {
      keep = kept.startsWith(work);
      throw new Error(`The update failed and the previous app could not be put back. It is at ${kept}.`, { cause: error });
    }
    throw error;
  } finally {
    if (!keep) {
      // The update itself is over either way, so this does not fail it.
      await rm(work, { recursive: true, force: true }).catch((error: unknown) =>
        log("WARN", "could not remove the update's folder", { folder: work, why: String(error) }),
      );
    }
  }
}
