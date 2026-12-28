/**
 * Node's `fs` for files that belong to the user. In the desktop app the host is Electron run as Node, whose own `fs`
 * takes an `.asar` for a folder: it cannot delete one, and it keeps every one it looked at open until the app quits,
 * so Windows lets nobody else delete it either. `original-fs` is `fs` without that. Plain Node has only the one. The
 * host's own files are inside `app.asar`, so what reads those needs `node:fs`.
 */
import * as nodeFs from "node:fs";
import { createRequire } from "node:module";

export const disk: typeof nodeFs = process.versions["electron"]
  ? (createRequire(import.meta.url)("original-fs") as typeof nodeFs)
  : nodeFs;
