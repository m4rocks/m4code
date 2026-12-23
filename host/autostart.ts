/** Registers the tray app at sign-in, separately for dev and release builds. */
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { Effect } from "effect";

import { type Failure, failure, messageOf } from "./base/errors.ts";
import { DEV, writeAtomic } from "./datadir.ts";
import { run } from "./platform/command.ts";
import { appProgram } from "./platform/process.ts";

/** The flag the sign-in entry starts the app with: no window, only the tray. */
export const HIDDEN_FLAG = "--hidden";

const NAME = DEV ? "m4code Dev" : "m4code";
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/** Quotes the program path for the desktop entry, refusing special characters. Throws a `Failure`. */
export function execQuote(exe: string): string {
  if (/["`$\\%]/.test(exe)) {
    throw failure(`m4code cannot register itself from ${exe}: move it to a folder without quotes, $, % or \\ in its path.`);
  }
  return `"${exe}"`;
}

/** An XDG autostart entry, which every desktop that follows the spec starts at sign-in. */
export const desktopEntry = (exe: string): string =>
  `[Desktop Entry]\nType=Application\nName=${NAME}\nExec=${execQuote(exe)} ${HIDDEN_FLAG}\nIcon=m4code\nX-GNOME-Autostart-enabled=true\n`;

const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A LaunchAgent launchd loads at the next sign-in. */
export const launchAgent = (label: string, exe: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${xml(exe)}</string><string>${HIDDEN_FLAG}</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`;

const attempt = (body: () => void): Effect.Effect<void, Failure> =>
  Effect.try({ try: body, catch: (error) => failure(messageOf(error), error) });

/** The current user's `Run` entry: no administrator rights needed, and Task Manager's Startup page can switch it off. */
export const windowsLogin = (on: boolean, exe: string, key: string = RUN_KEY): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const reg = `${process.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\reg.exe`;
    const checked = (args: string[]) =>
      Effect.flatMap(run(reg, args), (done) => (done.code === 0 ? Effect.void : Effect.fail(failure(done.stderr.trim()))));
    if (on) return yield* checked(["add", key, "/v", NAME, "/t", "REG_SZ", "/d", `"${exe}" ${HIDDEN_FLAG}`, "/f"]);
    // Removing what is not there is done already, and the message for it is in the system's language.
    if ((yield* run(reg, ["query", key, "/v", NAME])).code !== 0) return;
    yield* checked(["delete", key, "/v", NAME, "/f"]);
  });

function unixLogin(on: boolean, exe: string): Effect.Effect<void, Failure> {
  return attempt(() => {
    let path: string;
    let content: () => string;
    if (process.platform === "darwin") {
      const label = DEV ? "rocks.m4.code.dev" : "rocks.m4.code";
      path = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
      // It is not loaded now: `RunAtLoad` would start a second app.
      content = () => launchAgent(label, exe);
    } else {
      const xdg = process.env["XDG_CONFIG_HOME"];
      const config = xdg !== undefined && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
      path = join(config, "autostart", `${DEV ? "m4code-dev" : "m4code"}.desktop`);
      content = () => desktopEntry(exe);
    }
    if (on) writeAtomic(path, content());
    else rmSync(path, { force: true });
  }).pipe(Effect.mapError((error) => failure((error.cause as { message?: string })?.message ?? error.message, error)));
}

export const set = (on: boolean): Effect.Effect<void, Failure> =>
  Effect.suspend(() => (process.platform === "win32" ? windowsLogin(on, appProgram()) : unixLogin(on, appProgram())));
