/**
 * The one update the app is holding: downloaded when the client checks, installed when the user chooses to restart.
 * Installing asks the host to stop first, and starts it again when the install does not go ahead.
 */
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Downloaded, downloadRelease, findRelease, type UpdateSource } from "./download.ts";

/** What electron-builder's installer takes to update in place, showing its progress, and to start the app again. */
export const INSTALLER_ARGS: readonly string[] = ["--updated", "--force-run"];

export async function runWindowsInstaller(bytes: Buffer, version: string): Promise<void> {
  if (bytes.toString("latin1", 0, 2) !== "MZ") throw new Error("The update is not a Windows installer.");
  const folder = await mkdtemp(join(tmpdir(), "m4code-update-"));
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
    if (this.#pending !== null) return Promise.resolve(this.#pending.release.version);
    this.#checking ??= this.#download().finally(() => {
      this.#checking = null;
    });
    return this.#checking;
  }

  async #download(): Promise<string | null> {
    const source = this.#needs.source();
    const release = await findRelease(source);
    if (release === null) return null;
    this.#pending = await downloadRelease(source, release);
    return release.version;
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
