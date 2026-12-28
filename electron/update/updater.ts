/**
 * The one update the app is holding: downloaded when the client checks, installed when the user chooses to restart.
 * Installing asks the host to stop first, and starts it again when the install does not go ahead.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { UpdateState } from "@/protocol/UpdateState";

import type { HostState } from "../host-link.ts";
import { type Downloaded, downloadRelease, findRelease, type UpdateSource } from "../../host/update/download.ts";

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

/** Whether an install refusal means sessions are busy (and waiting may clear) rather than a hard failure. */
const BUSY_SESSION_PATTERN = /session/i;

/** The shell's view of its own update: a state machine around the updater that the host drives over the socket. */
export class ShellUpdater {
  readonly #updater: Pick<Updater, "check" | "install">;
  readonly #canUpdate: boolean;
  readonly #now: () => number;
  #state: UpdateState;
  #hostState: HostState = { working: [], closeToTray: true, autoResumeOnStartup: false };
  #listeners = new Set<(state: UpdateState) => void>();
  #beforeInstall: ((state: UpdateState) => Promise<void>) | null = null;
  #checking: Promise<UpdateState> | null = null;
  #installTask: Promise<void> | null = null;
  #lastStamp = 0;

  constructor(options: {
    updater: Pick<Updater, "check" | "install">;
    version: string;
    canUpdate: boolean;
    now?: () => number;
  }) {
    this.#updater = options.updater;
    this.#canUpdate = options.canUpdate;
    this.#now = options.now ?? Date.now;
    this.#state = {
      canUpdate: options.canUpdate,
      version: options.version,
      status: "idle",
      availableVersion: null,
      waitingSessions: 0,
      error: null,
      checkedAt: null,
    };
  }

  current(): UpdateState {
    return this.#state;
  }

  onChange(listener: (state: UpdateState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setBeforeInstall(hook: ((state: UpdateState) => Promise<void>) | null): void {
    this.#beforeInstall = hook;
  }

  /** Resolves when any background install has finished, for deterministic tests. */
  whenSettled(): Promise<void> {
    return this.#installTask ?? Promise.resolve();
  }

  /** A monotonic timestamp for ordering reports: never repeats, never goes back. */
  #nextStamp(): number {
    return (this.#lastStamp = Math.max(this.#now(), this.#lastStamp + 1));
  }

  #emit(): void {
    for (const listener of this.#listeners) listener(this.#state);
  }

  #set(next: Partial<UpdateState>): UpdateState {
    this.#state = { ...this.#state, ...next, updatedAt: this.#nextStamp() };
    this.#emit();
    return this.#state;
  }

  onHostState(next: HostState): void {
    this.#hostState = next;
    if (this.#state.status !== "waitingForIdle") return;
    if (next.autoResumeOnStartup || next.working.length === 0) {
      void this.#startInstall();
    } else if (next.working.length !== this.#state.waitingSessions) {
      this.#set({ waitingSessions: next.working.length });
    }
  }

  check(): Promise<UpdateState> {
    if (!this.#canUpdate) throw new Error("Check for updates from an installed desktop build.");
    if (this.#state.status === "installing" || this.#state.status === "waitingForIdle") {
      return Promise.resolve(this.#state);
    }
    this.#checking ??= this.#runCheck().finally(() => {
      this.#checking = null;
    });
    return this.#checking;
  }

  async #runCheck(): Promise<UpdateState> {
    this.#set({ status: "checking", error: null });
    try {
      const next = await this.#updater.check();
      // A concurrent install may have moved the state on while the check was in flight; never clobber it.
      if (this.#state.status === "waitingForIdle" || this.#state.status === "installing") return this.#state;
      return this.#set({
        status: next !== null ? "ready" : "idle",
        availableVersion: next,
        waitingSessions: 0,
        error: null,
        checkedAt: this.#now(),
      });
    } catch (error) {
      if (this.#state.status === "waitingForIdle" || this.#state.status === "installing") return this.#state;
      return this.#set({
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        checkedAt: this.#now(),
      });
    }
  }

  async install(beforeInstall?: (state: UpdateState) => Promise<void>): Promise<UpdateState> {
    if (!this.#canUpdate) throw new Error("Install updates from an installed desktop build.");
    if (this.#state.status === "installing") return this.#state;
    // A check in flight may still deliver an update; wait for it, then re-evaluate from the top.
    const checking = this.#checking;
    if (checking !== null) {
      await checking;
      const after = this.current();
      if (after.status === "installing" || after.status === "waitingForIdle") return after;
    }
    if (this.#state.availableVersion === null) {
      throw new Error("No downloaded update is ready. Check for updates first.");
    }
    if (this.#hostState.autoResumeOnStartup || this.#hostState.working.length === 0) {
      return this.#startInstall(beforeInstall);
    }
    return this.#set({
      status: "waitingForIdle",
      waitingSessions: this.#hostState.working.length,
      error: null,
    });
  }

  cancel(): UpdateState {
    if (this.#state.status !== "waitingForIdle") return this.#state;
    return this.#set({
      status: this.#state.availableVersion !== null ? "ready" : "idle",
      waitingSessions: 0,
      error: null,
    });
  }

  async #startInstall(beforeInstall?: (state: UpdateState) => Promise<void>): Promise<UpdateState> {
    const installing = this.#set({ status: "installing", waitingSessions: 0, error: null });
    const hook = beforeInstall ?? this.#beforeInstall;
    if (hook !== null && hook !== undefined) {
      try {
        await hook(this.current());
      } catch (error) {
        // The host did not acknowledge the install; abort before stopping anything and restore the ready state.
        this.#set({
          status: this.#state.availableVersion !== null ? "ready" : "idle",
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      // Sessions may have started while the acknowledgement was in flight; defer again rather than stop them.
      if (!this.#hostState.autoResumeOnStartup && this.#hostState.working.length > 0) {
        return this.#set({
          status: "waitingForIdle",
          waitingSessions: this.#hostState.working.length,
          error: null,
        });
      }
    }
    this.#installTask = this.#updater
      .install()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        // A busy refusal is recoverable: go back to waiting rather than losing the deferred install.
        if (!this.#hostState.autoResumeOnStartup && this.#hostState.working.length > 0 && BUSY_SESSION_PATTERN.test(message)) {
          this.#set({
            status: "waitingForIdle",
            waitingSessions: this.#hostState.working.length,
            error: null,
          });
          return;
        }
        this.#set({
          status: "error",
          error: message,
          waitingSessions: 0,
        });
      })
      .finally(() => {
        this.#installTask = null;
      });
    return installing;
  }
}
