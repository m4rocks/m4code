/**
 * The one update the app is holding: downloaded when the client checks, installed when the user chooses to restart.
 * Installing asks the host to stop first, and starts it again when the install does not go ahead.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Downloaded, downloadRelease, findRelease, type UpdateSource } from "./download.ts";

/** What electron-builder's installer takes to update in place, showing its progress, and to start the app again. */
export const INSTALLER_ARGS: readonly string[] = ["--updated", "--force-run"];

const UPDATE_DIR_PREFIX = "m4code-update-";
/** Only remove leftover installer folders older than this, so a concurrent install in another build is never touched. */
const STALE_UPDATE_DIR_MS = 60 * 60_000;

/** Removes leftover temp folders from earlier Windows installer runs. */
export async function cleanOldUpdateFolders(root = tmpdir(), now = Date.now()): Promise<void> {
  const names = await readdir(root).catch(() => []);
  await Promise.all(
    names
      .filter((name) => name.startsWith(UPDATE_DIR_PREFIX))
      .map(async (name) => {
        const path = join(root, name);
        const info = await stat(path).catch(() => null);
        if (info === null || now - info.mtimeMs < STALE_UPDATE_DIR_MS) return;
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
      }),
  );
}

export async function runWindowsInstaller(bytes: Buffer, version: string): Promise<void> {
  if (bytes.toString("latin1", 0, 2) !== "MZ") throw new Error("The update is not a Windows installer.");
  await cleanOldUpdateFolders();
  const folder = await mkdtemp(join(tmpdir(), UPDATE_DIR_PREFIX));
  const installer = join(folder, `m4code_${version}_setup.exe`);
  await writeFile(installer, bytes, { flag: "wx" });
  await new Promise<void>((resolve, reject) => {
    const child = spawn(installer, INSTALLER_ARGS, { detached: true, stdio: "ignore" });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", reject);
  });
}

export interface UpdaterNeeds {
  /** Throws why this build cannot update. */
  readonly source: () => UpdateSource;
  /** End what runs so files can be replaced; throws why that may not happen now. Returns how to start it again. */
  readonly stopForUpdate: () => Promise<() => Promise<void>>;
  /** Replace the app. */
  readonly install: (bytes: Buffer, version: string) => Promise<void>;
  /** The app was replaced: end this one. */
  readonly restart: () => void;
}

export class Updater {
  readonly #needs: UpdaterNeeds;
  #pending: Downloaded | null = null;
  #checking: Promise<string | null> | null = null;
  #installing = false;

  constructor(needs: UpdaterNeeds) {
    this.#needs = needs;
  }

  /** The version that is downloaded and ready, or null when there is nothing newer. */
  check(): Promise<string | null> {
    this.#checking ??= this.#download().finally(() => {
      this.#checking = null;
    });
    return this.#checking;
  }

  async #download(): Promise<string | null> {
    const existing = this.#pending;
    let source: UpdateSource;
    let release;
    try {
      source = this.#needs.source();
      release = await findRelease(source);
    } catch (error) {
      // Keep an already-downloaded update ready if a later feed check fails.
      if (existing !== null) return existing.release.version;
      throw error;
    }
    if (release === null) {
      // The feed answered cleanly with no newer release (e.g. a withdrawn update), so drop any stale download.
      this.#pending = null;
      return null;
    }
    if (existing !== null && existing.release.version === release.version) return existing.release.version;
    try {
      this.#pending = await downloadRelease(source, release);
      return release.version;
    } catch (error) {
      if (existing !== null) return existing.release.version;
      throw error;
    }
  }

  async install(): Promise<void> {
    const pending = this.#pending;
    if (pending === null) throw new Error("Check for updates again.");
    if (this.#installing) return;
    this.#installing = true;
    try {
      const startAgain = await this.#needs.stopForUpdate();
      try {
        await this.#needs.install(pending.bytes, pending.release.version);
      } catch (error) {
        await startAgain();
        throw error;
      }
      this.#pending = null;
      this.#needs.restart();
    } finally {
      this.#installing = false;
    }
  }
}
