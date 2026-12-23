import { spawn } from "node:child_process";
import { join } from "node:path";

import { app, BrowserWindow } from "electron";

// Chromium's own files. Electron would put them in `m4code`, which on macOS is the folder the host keeps its data in.
app.setPath("userData", join(app.getPath("appData"), "rocks.m4.code", "window"));

const host = join(import.meta.dirname, "host.mjs");

/** The host's answer to `--selfcheck`, run the way the app runs the host: this program, as Node. */
function checkHost(): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [host, "--selfcheck"], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    child.once("error", (error) => resolve({ code: null, output: String(error) }));
    child.once("close", (code) => resolve({ code, output }));
  });
}

async function start(): Promise<void> {
  const started = performance.now();
  const report = await checkHost();
  if (process.argv.includes("--selfcheck")) {
    process.stdout.write(`${JSON.stringify({ version: app.getVersion(), hostMs: Math.round(performance.now() - started), ...report })}\n`);
    app.exit(report.code ?? 1);
  } else {
    const window = new BrowserWindow({ width: 900, height: 600, show: false, webPreferences: { sandbox: true, contextIsolation: true } });
    window.once("ready-to-show", () => window.show());
    await window.loadURL(`data:text/html,${encodeURIComponent(`<title>m4code ${app.getVersion()}</title><pre>m4code ${app.getVersion()}\n${report.output}</pre>`)}`);
  }
}

// Not a top-level await: Electron is not ready until this file has finished loading.
void app.whenReady().then(start);
