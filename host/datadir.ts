/** m4code's own data directory, the lock that gives one host the folder, and the small file helpers that write into it. */
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Clock, Effect } from "effect";

import { type Failure, failure, messageOf } from "./base/errors.ts";
import { processRunning } from "./platform/process.ts";

/**
 * A debug build is its own app beside an installed m4code: its own data folder, tailnet port and device name, so
 * running it never takes over what the installed one has. The build replaces `process.env.M4CODE_RELEASE` with `"1"`
 * for a release and `process.env.M4CODE_FLAVOR` with `"spike"` for a spike; a packaged spike is not a debug build.
 */
export const isDevBuild = (release: string | undefined, flavor: string | undefined): boolean =>
  release !== "1" && flavor !== "spike";
export const DEV: boolean = isDevBuild(process.env.M4CODE_RELEASE, process.env.M4CODE_FLAVOR);

export function dataDir(): string {
  return process.env["M4CODE_DATA_DIR"] ?? appDataDir();
}

/**
 * A new app chooses its own build's folder, never the folder inherited from a parent agent. `M4CODE_DATA_DIR` routes
 * child helpers; `--data` is the explicit override for app and host startup.
 */
export function appDataDir(): string {
  return defaultDataDirFor(DEV);
}

/**
 * - Windows: `%LOCALAPPDATA%\m4rocks\<m4code|m4code Dev>\data\v1`
 * - macOS: `~/Library/Application Support/<m4code|m4code-Dev>/v1`
 * - Linux: `$XDG_DATA_HOME/<m4code|m4code-Dev>/v1`, which is under `~/.local/share` unless set
 *
 * Changing this path without migrating orphans every existing user's `state.sqlite`.
 */
export function defaultDataDirFor(dev: boolean): string {
  const app = dev ? "m4code Dev" : "m4code";
  const home = homedir();
  // The host keeps everything in `v1/`, so it never shares request files or a lock with the legacy app.
  if (home === "") return ".";
  if (process.platform === "win32") {
    return join(process.env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "m4rocks", app, "data", "v1");
  }
  const support =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : // The XDG specification has a relative path ignored.
        [process.env["XDG_DATA_HOME"]].find((path) => path?.startsWith("/")) ?? join(home, ".local", "share");
  return join(support, app.replaceAll(" ", "-"), "v1");
}

export const safeFileStem = (id: string): string => Array.from(id).map((c) => (/^[A-Za-z0-9_-]$/.test(c) ? c : "_")).join("");

/**
 * How many times a rename over a file someone holds is tried, 5 ms apart (about two seconds on an idle machine). Counting
 * attempts rather than a wall-clock deadline keeps a busy machine that deschedules this process from giving up early.
 */
const REPLACE_ATTEMPTS = 400;

/**
 * Renames `temporary` over `path`. Windows refuses while anyone has `path` open, as an antivirus or whoever waits for
 * `host.json` does for a moment, so there it is tried again until they let go.
 */
export function replaceFile(temporary: string, path: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(temporary, path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code) || attempt >= REPLACE_ATTEMPTS) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

/** Replaces `path` with `text` so a reader never sees half of it. Throws what the file system threw. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(tmp, text);
  try {
    replaceFile(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Removes the files in `dir` that have not been modified for `maxAgeSecs`. The caller decides the age. */
export const prune = (dir: string, maxAgeSecs: number): Effect.Effect<void> =>
  Effect.promise(async () => {
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      const path = join(dir, name);
      try {
        const age = Math.floor((Date.now() - (await stat(path)).mtimeMs) / 1000);
        if (age > maxAgeSecs) await unlink(path);
      } catch {
        // Gone already, or not a file that can be removed.
      }
    }
  });

/*
 * One host per data folder.
 *
 * The Rust host held an OS file lock on `m4code.lock`, which Node cannot take. This host holds an exclusive SQLite
 * transaction on `host.lock.sqlite` for as long as it runs:
 *
 * - SQLite takes an OS lock for it, so of two hosts only one gets it.
 * - The OS drops the lock when the process ends, however it ends. A crash never leaves a folder locked.
 *
 * An old Rust host does not know that file, so holding it is not enough. It is looked for after the transaction is
 * ours, and if it is there the transaction is given back:
 *
 * - Windows: its lock on `m4code.lock` is mandatory. Reading the file's first byte fails with `EBUSY` while it is held,
 *   although the file is empty.
 * - Unix: its `flock` is advisory and cannot be seen from here. It is taken to be running when `host.json` names a
 *   process that is alive and a port that answers.
 *
 * What this cannot do: stop an old Rust host that starts *after* this one. And on Unix, an old host is missed in the
 * moment between taking its lock and writing `host.json`, while an unrelated process that has since taken both the pid
 * and the port in a left-over `host.json` would be mistaken for it.
 */
const LOCK_FILE = "host.lock.sqlite";
const RUST_LOCK_FILE = "m4code.lock";

export interface FolderLock {
  /** Lets the folder go. Harmless to call again. */
  readonly release: () => void;
}

/** Keeps each open database reachable: a collected one would be closed, and its lock with it. */
const held = new Set<DatabaseSync>();

/** `null` while another connection has it. Throws for anything else. */
function takeOwnLock(dir: string): FolderLock | null {
  const db = new DatabaseSync(join(dir, LOCK_FILE));
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    // SQLITE_BUSY, in the low byte of an extended result code.
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === 5) return null;
    throw error;
  }
  held.add(db);
  return {
    release: () => {
      if (held.delete(db)) db.close();
    },
  };
}

function rustHoldsOnWindows(dir: string): boolean {
  let fd: number;
  try {
    fd = openSync(join(dir, RUST_LOCK_FILE), "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    readSync(fd, new Uint8Array(1), 0, 1, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EBUSY") return true;
    throw error;
  } finally {
    closeSync(fd);
  }
}

/** Whether the host `host.json` describes is still there: its process alive and its port answering. */
export async function advertisedHostRuns(dir: string): Promise<boolean> {
  let host: string;
  let port: number;
  try {
    const advert = JSON.parse(readFileSync(join(dir, "host.json"), "utf8")) as { url?: unknown; pid?: unknown };
    if (typeof advert.url !== "string" || typeof advert.pid !== "number" || !processRunning(advert.pid)) return false;
    const url = new URL(advert.url);
    host = url.hostname.replace(/^\[|\]$/g, "");
    port = Number(url.port);
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const answer = (running: boolean) => {
      socket.destroy();
      resolve(running);
    };
    // A loopback connect can take more than a second while a busy machine starves the event loop.
    socket.setTimeout(4_000, () => answer(false));
    socket.once("connect", () => answer(true));
    socket.once("error", () => answer(false));
  });
}

const rustHostRuns = (dir: string): Effect.Effect<boolean, Failure> =>
  Effect.tryPromise({
    try: async () => (process.platform === "win32" ? rustHoldsOnWindows(dir) : advertisedHostRuns(dir)),
    catch: (error) => failure(messageOf(error), error),
  });

const RETRY_MS = 100;

/** Plain-Promise counterpart of `lock`, so the desktop shell does not load Effect just to wait on an updater lock. */
export async function acquireLock(dir: string, patienceMs: number): Promise<FolderLock | null> {
  mkdirSync(dir, { recursive: true });
  const start = Date.now();
  while (true) {
    const ours = takeOwnLock(dir);
    if (ours !== null) {
      let rust: boolean;
      try {
        rust = process.platform === "win32" ? rustHoldsOnWindows(dir) : await advertisedHostRuns(dir);
      } catch (error) {
        ours.release();
        throw error;
      }
      if (!rust) return ours;
      ours.release();
    }
    if (Date.now() - start >= patienceMs) return null;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/**
 * Takes the data folder for this process, until `release` or the process ends. `null` when another m4code holds it.
 * Waits up to `patienceMs` first, because an update or restart starts the new app while the old one is still closing.
 */
export const lock = (dir: string, patienceMs: number): Effect.Effect<FolderLock | null, Failure> =>
  Effect.gen(function* () {
    const attempt = <A>(body: () => A) => Effect.try({ try: body, catch: (error) => failure(messageOf(error), error) });
    yield* attempt(() => mkdirSync(dir, { recursive: true }));
    const start = yield* Clock.currentTimeMillis;
    while (true) {
      const ours = yield* attempt(() => takeOwnLock(dir));
      if (ours !== null) {
        const rust = yield* rustHostRuns(dir).pipe(Effect.onError(() => Effect.sync(ours.release)));
        if (!rust) return ours;
        ours.release();
      }
      if ((yield* Clock.currentTimeMillis) - start >= patienceMs) return null;
      yield* Effect.sleep(RETRY_MS);
    }
  });
