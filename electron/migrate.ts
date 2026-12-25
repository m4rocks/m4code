/**
 * What an install of the Tauri app leaves behind that this one takes over, once each: the database (copied aside before
 * the new host first opens it), the window's place, and the web page's storage (paired hosts, tokens, the client ID).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { writeAtomic } from "../host/datadir.ts";
import { readTauriState, type WindowState } from "./window-state.ts";

export type Step = "database" | "window" | "storage";

/** Which steps are done, in `<userData>/moved-from-tauri.json`. A step that failed runs again at the next start. */
export class Moved {
  readonly #path: string;
  readonly #done: Set<string>;

  constructor(userData: string) {
    this.#path = join(userData, "moved-from-tauri.json");
    let done: unknown = [];
    try {
      done = JSON.parse(readFileSync(this.#path, "utf8"));
    } catch {
      // Nothing moved yet.
    }
    this.#done = new Set(Array.isArray(done) ? done.filter((step) => typeof step === "string") : []);
  }

  has(step: Step): boolean {
    return this.#done.has(step);
  }

  done(step: Step): void {
    this.#done.add(step);
    writeAtomic(this.#path, JSON.stringify([...this.#done]));
  }
}

/**
 * Copy `<data>/state.sqlite` to `<data>/backups/` as it is now, write-ahead log included, even while the old app holds
 * it. An existing copy is never written over: it is the one from before this app touched the data. Rejects when the copy
 * cannot be made, so the host is not started on data that has none. Answers the copy, or null without a database.
 */
export async function backupDatabase(data: string): Promise<string | null> {
  const source = join(data, "state.sqlite");
  if (!existsSync(source)) return null;
  const folder = join(data, "backups");
  const copy = join(folder, "state-before-electron.sqlite");
  if (existsSync(copy)) return copy;
  mkdirSync(folder, { recursive: true });
  const partial = `${copy}.partial`;
  rmSync(partial, { force: true });
  const db = new DatabaseSync(source);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA wal_checkpoint(TRUNCATE); BEGIN IMMEDIATE");
    // With writers locked out and an empty log, the file is the whole database, and copying it takes a quarter of the time
    // SQLite needs to write it anew.
    const log = statSync(`${source}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    if (log === 0) await copyFile(source, partial);
    db.exec("ROLLBACK");
    if (log !== 0) db.prepare("VACUUM INTO ?").run(partial);
    renameSync(partial, copy);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  } finally {
    db.close();
  }
  return copy;
}

/** The window's place in Tauri's configuration folder, `<appData>/<identifier>`. */
export function tauriWindowState(appData: string, appId: string): WindowState | null {
  try {
    return readTauriState(readFileSync(join(appData, appId, ".window-state.json"), "utf8"));
  } catch {
    return null;
  }
}

/** WebView2's storage folder for the Tauri app, under `%LOCALAPPDATA%`. */
export const webView2Storage = (localAppData: string, appId: string): string =>
  join(localAppData, appId, "EBWebView", "Default", "Local Storage");

/** Every `localstorage.sqlite3` under WebKit's folder for the Tauri app (`~/Library/WebKit/<identifier>`). */
export function webKitStorageFiles(root: string): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return webKitStorageFiles(path);
    // The layout of older WebKit names the origin in the file.
    return entry.name === "localstorage.sqlite3" || entry.name.startsWith("tauri_localhost") && entry.name.endsWith(".localstorage") ? [path] : [];
  });
}

/** WebKit keeps local storage in SQLite, its values as UTF-16. Throws when the file cannot be read. */
export function readWebKitStorage(file: string): [string, string][] {
  // Read-write, so that SQLite can apply a write-ahead log the old app left.
  const db = new DatabaseSync(file);
  try {
    return db
      .prepare("SELECT key, value FROM ItemTable")
      .all()
      .flatMap((row) => {
        const { key, value } = row as { key: unknown; value: unknown };
        if (typeof key !== "string") return [];
        if (typeof value === "string") return [[key, value] as [string, string]];
        return value instanceof Uint8Array ? [[key, Buffer.from(value).toString("utf16le")] as [string, string]] : [];
      });
  } finally {
    db.close();
  }
}

/** Script for the app's own origin that adds what it does not have yet, never over what the new app wrote. */
export const storageScript = (entries: readonly [string, string][]): string =>
  `for (const [key, value] of ${JSON.stringify(entries)}) if (localStorage.getItem(key) === null) localStorage.setItem(key, value);`;
