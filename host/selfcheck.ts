/**
 * `m4code --selfcheck`: proves the installed program can do what only a packaged build can get wrong, without touching
 * the data folder: start as a plain Node process, open SQLite, load the terminal module and run something in it.
 */
import { DatabaseSync } from "node:sqlite";

import { spawn } from "node-pty";

export async function selfcheck(): Promise<Record<string, unknown>> {
  const db = new DatabaseSync(":memory:");
  const row = db.prepare("SELECT sqlite_version() AS version").get();
  db.close();
  return {
    node: process.versions.node,
    electron: process.versions["electron"] ?? null,
    platform: `${process.platform}-${process.arch}`,
    sqlite: row?.["version"],
    terminal: await echoInTerminal(),
  };
}

/** What a shell prints in a real terminal, or why it did not. */
function echoInTerminal(): Promise<string> {
  const windows = process.platform === "win32";
  return new Promise((resolve) => {
    let seen = "";
    try {
      const terminal = windows
        ? spawn("cmd.exe", ["/c", "echo m4code-ok"], { cols: 80, rows: 24 })
        : spawn("/bin/sh", ["-c", "echo m4code-ok"], { cols: 80, rows: 24 });
      const late = setTimeout(() => {
        terminal.kill();
        resolve(`no answer: ${JSON.stringify(seen)}`);
      }, 10_000);
      terminal.onData((data) => {
        seen += data;
      });
      terminal.onExit(() => {
        clearTimeout(late);
        resolve(seen.includes("m4code-ok") ? "ok" : `unexpected: ${JSON.stringify(seen)}`);
      });
    } catch (error) {
      resolve(`failed: ${String(error)}`);
    }
  });
}
