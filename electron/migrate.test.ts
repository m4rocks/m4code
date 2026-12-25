import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { backupDatabase, Moved, readWebKitStorage, storageScript, tauriWindowState, webKitStorageFiles } from "./migrate.ts";

const folders: string[] = [];
const folder = () => {
  const made = mkdtempSync(join(tmpdir(), "m4code-migrate-"));
  folders.push(made);
  return made;
};
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

const values = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare("SELECT x FROM t ORDER BY x").all().map((row) => row["x"]);
  db.close();
  return rows;
};

describe("Moved", () => {
  it("remembers each step across starts, and starts over from a broken file", () => {
    const data = folder();
    new Moved(data).done("database");
    expect(new Moved(data).has("database")).toBe(true);
    expect(new Moved(data).has("storage")).toBe(false);
    writeFileSync(join(data, "moved-from-tauri.json"), "{");
    expect(new Moved(data).has("database")).toBe(false);
  });
});

describe("backupDatabase", () => {
  it("copies what a running app has written, also what is only in the log, and never writes over a copy", async () => {
    const data = folder();
    const db = new DatabaseSync(join(data, "state.sqlite"));
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1)");
    const copy = (await backupDatabase(data))!;
    expect(values(copy)).toEqual([1]);
    db.exec("INSERT INTO t VALUES (2)");
    db.close();
    expect(await backupDatabase(data)).toBe(copy);
    expect(values(copy)).toEqual([1]);
  });

  it("still copies everything while a reader keeps the log from being emptied", async () => {
    const data = folder();
    const db = new DatabaseSync(join(data, "state.sqlite"));
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1)");
    const reader = new DatabaseSync(join(data, "state.sqlite"));
    reader.exec("BEGIN; SELECT * FROM t");
    db.exec("INSERT INTO t VALUES (2)");
    expect(values((await backupDatabase(data))!)).toEqual([1, 2]);
    reader.close();
    db.close();
  }, 20_000);

  it("has nothing to copy without a database, and fails on a broken one", async () => {
    const data = folder();
    expect(await backupDatabase(data)).toBeNull();
    writeFileSync(join(data, "state.sqlite"), "not a database, and long enough to be read as one ".repeat(20));
    await expect(backupDatabase(data)).rejects.toThrow();
    expect(existsSync(join(data, "backups", "state-before-electron.sqlite"))).toBe(false);
  });
});

describe("Tauri's files", () => {
  it("finds the window state under the identifier", () => {
    const appData = folder();
    expect(tauriWindowState(appData, "rocks.m4.code.spike")).toBeNull();
    mkdirSync(join(appData, "rocks.m4.code.spike"));
    writeFileSync(join(appData, "rocks.m4.code.spike", ".window-state.json"), '{"main":{"width":800,"height":600,"x":1,"y":2}}');
    expect(tauriWindowState(appData, "rocks.m4.code.spike")).toMatchObject({ width: 800, position: { x: 1, y: 2 } });
  });

  it("reads WebKit's local storage wherever it sits under the app's folder", () => {
    const root = folder();
    const deep = join(root, "WebsiteData", "Default", "abc", "abc", "LocalStorage");
    mkdirSync(deep, { recursive: true });
    const db = new DatabaseSync(join(deep, "localstorage.sqlite3"));
    db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB NOT NULL)");
    db.prepare("INSERT INTO ItemTable VALUES (?, ?)").run("m4code.clientId", Buffer.from("idé 👋", "utf16le"));
    db.close();
    const files = webKitStorageFiles(root);
    expect(files).toEqual([join(deep, "localstorage.sqlite3")]);
    expect(readWebKitStorage(files[0]!)).toEqual([["m4code.clientId", "idé 👋"]]);
    expect(webKitStorageFiles(join(root, "none"))).toEqual([]);
  });

  it("adds stored values without writing over the new app's", () => {
    const stored = new Map([["kept", "new"]]);
    const localStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) };
    new Function("localStorage", storageScript([["kept", "old"], ["</script>\u2028", "'\""]]))(localStorage);
    expect([...stored]).toEqual([["kept", "new"], ["</script>\u2028", "'\""]]);
  });
});
