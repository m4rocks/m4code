/** The editors the "Open in" button knows. */
import { statSync } from "node:fs";

import { Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import type { Editor } from "../store/settings.ts";
import { findExecutable } from "./find.ts";
import { spawnDetached } from "./process.ts";

interface Info {
  readonly label: string;
  /** What the "Open in …" rows call it. */
  readonly short: string;
  readonly command: string;
  readonly windows: readonly string[];
  readonly unix: readonly string[];
}

export const EDITORS: Readonly<Record<Editor, Info>> = {
  VsCode: {
    label: "Visual Studio Code",
    short: "VS Code",
    command: "code",
    windows: ["%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\bin\\code.cmd", "%ProgramFiles%\\Microsoft VS Code\\bin\\code.cmd"],
    unix: ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code", "/usr/local/bin/code"],
  },
  Zed: {
    label: "Zed",
    short: "Zed",
    command: "zed",
    windows: ["%LOCALAPPDATA%\\Programs\\Zed\\bin\\zed.exe", "%LOCALAPPDATA%\\Programs\\Zed\\Zed.exe"],
    unix: ["/Applications/Zed.app/Contents/MacOS/cli", "/usr/local/bin/zed"],
  },
};

/** Puts each `%NAME%` in place; a name that is not set becomes nothing, and a lone `%` stays. */
export const expandEnv = (value: string): string => value.replace(/%([^%]*)%/g, (_, name: string) => process.env[name] ?? "");

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The editor's command-line launcher: on the `PATH` first, then where it is usually installed. */
export const locateEditor = (editor: Editor): Effect.Effect<string | null> => {
  const info = EDITORS[editor];
  const known = process.platform === "win32" ? info.windows.map(expandEnv) : info.unix;
  return Effect.map(findExecutable(info.command), (found) => found ?? known.find(isFile) ?? null);
};

export const openInEditor = (editor: Editor, project: string): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const { label } = EDITORS[editor];
    const exe = yield* locateEditor(editor);
    if (exe === null) return yield* Effect.fail(failure(`${label} was not found on this machine`));
    yield* spawnDetached(exe, [project]).pipe(Effect.mapError((error) => failure(`Could not launch ${label}: ${error.message}`, error)));
  });
