/**
 * Reads the Tauri app's web storage. On Windows that is a Chromium LevelDB, so Chromium reads it: a copy of the folder
 * becomes a session of its own, where a blank page stands in for the Tauri app's origin. On macOS it is WebKit's SQLite.
 */
import { existsSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { BrowserWindow, session } from "electron";

import { readWebKitStorage, webKitStorageFiles, webView2Storage } from "./migrate.ts";

/** The origin Tauri 2 serves its pages from on Windows. */
const TAURI_ORIGIN = "http://tauri.localhost";

/**
 * The copy holds tokens, so it goes. Chromium keeps its files open for some seconds after use, so what is left when the
 * app ends goes at the next start, which calls this first.
 */
export const removeStorageCopy = (userData: string): Promise<void> =>
  rm(join(userData, "tauri-storage-copy"), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => undefined);

async function readWebView2(folder: string, userData: string): Promise<[string, string][]> {
  await removeStorageCopy(userData);
  const copy = join(userData, "tauri-storage-copy");
  try {
    // `LOCK` belongs to whoever has the database open, and is made again.
    await cp(folder, join(copy, "Local Storage"), { recursive: true, filter: (source) => basename(source) !== "LOCK" });
    const old = session.fromPath(copy);
    old.protocol.handle("http", () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
    const window = new BrowserWindow({ show: false, webPreferences: { session: old, sandbox: true } });
    try {
      await window.loadURL(`${TAURI_ORIGIN}/`);
      return (await window.webContents.executeJavaScript("Object.entries(localStorage)")) as [string, string][];
    } finally {
      window.destroy();
      old.protocol.unhandle("http");
    }
  } finally {
    void removeStorageCopy(userData);
  }
}

/** Empty when there is nothing to take over. Throws when there is and it cannot be read. */
export async function readTauriStorage(appId: string, userData: string): Promise<[string, string][]> {
  if (process.platform === "win32") {
    const folder = webView2Storage(process.env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local"), appId);
    return existsSync(folder) ? readWebView2(folder, userData) : [];
  }
  if (process.platform !== "darwin") return [];
  return webKitStorageFiles(join(homedir(), "Library", "WebKit", appId)).flatMap(readWebKitStorage);
}
