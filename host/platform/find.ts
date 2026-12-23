/** Finding programs, and the `PATH` they are looked for in. */
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";

import { Effect } from "effect";

import { messageOf } from "../base/errors.ts";
import { log } from "../logging.ts";
import { run } from "./command.ts";
import { joinPaths, pathKey, splitPaths } from "./paths.ts";
import { powershell, powershellArgs } from "./powershell.ts";

const WINDOWS = process.platform === "win32";

/**
 * The `PATH` of the user's login shell, as `reloadPath` last read it (macOS and Linux). A desktop-launched app gets a
 * minimal `PATH`, so programs are looked for here as well.
 */
let loginPath: string | null = null;

function isExecutable(path: string): boolean {
  try {
    if (WINDOWS) {
      // Not `stat`: the Store's app aliases are links that cannot be followed.
      const found = lstatSync(path);
      return found.isFile() || found.isSymbolicLink();
    }
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidates(path: string): string[] {
  if (!WINDOWS) return [path];
  const extensions = (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => ext !== "");
  const own = extname(path).toLowerCase();
  return extensions.some((ext) => ext.toLowerCase() === own) ? [path] : extensions.map((ext) => path + ext);
}

/** `name` in the folders of `path`, or itself when it already says where it is. */
export function which(name: string, path: string | undefined = process.env["PATH"]): string | null {
  if (name === "") return null;
  if (name.includes("/") || (WINDOWS && name.includes("\\"))) return candidates(resolve(name)).find(isExecutable) ?? null;
  for (const dir of splitPaths(path ?? "")) {
    if (dir === "") continue;
    const found = candidates(resolve(dir, name)).find(isExecutable);
    if (found !== undefined) return found;
  }
  return null;
}

/** `PATH` lookup (honors `PATHEXT` on Windows). On macOS and Linux a miss also looks in the login shell's `PATH`. */
export const findExecutable = (name: string): Effect.Effect<string | null> =>
  Effect.suspend(() => {
    const found = which(name);
    if (found !== null || WINDOWS) return Effect.succeed(found);
    const inLogin = () => (loginPath === null ? null : which(name, loginPath));
    const known = inLogin();
    return known !== null ? Effect.succeed(known) : Effect.map(ensureLoginPath, inLogin);
  });

/**
 * The folders of the fresh `PATH` first, then whatever this process had that it lacks (for example folders a launcher
 * added for m4code alone). Each folder appears once.
 */
export function rebuiltPath(fresh: readonly string[], current: string): string {
  const seen = new Set<string>();
  const dirs = [...fresh, ...splitPaths(current)].filter((dir) => {
    const key = pathKey(dir);
    if (dir === "" || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return joinPaths(dirs) ?? current;
}

const PATH_BEGIN = "<<m4code-path";
const PATH_END = "m4code-path>>";

/** The text between the markers, ignoring whatever the shell's startup files printed around them. */
export function pathBetweenMarkers(output: string): string | null {
  const begin = output.indexOf(PATH_BEGIN);
  if (begin < 0) return null;
  const after = output.slice(begin + PATH_BEGIN.length);
  const end = after.indexOf(PATH_END);
  return end < 0 ? null : after.slice(0, end);
}

export const PRINT_PATH = `printf '%s%s%s' '${PATH_BEGIN}' "$PATH" '${PATH_END}'`;

/**
 * Runs `script` in `shell` as a login shell and returns the `PATH` it printed. Interactive (`-i`) so `.zshrc` runs
 * too, which is where nvm and friends add theirs. The shell gets a session of its own, without a controlling terminal.
 */
export const pathFromShell = (shell: string, script: string, waitMs: number): Effect.Effect<string | null> =>
  run(shell, ["-l", "-i", "-c", script]).pipe(
    Effect.map((output) => pathBetweenMarkers(output.stdout.toString("utf8"))),
    Effect.timeoutOrElse({ duration: waitMs, orElse: () => Effect.succeed(null) }),
    Effect.orElseSucceed(() => null),
  );

/** `SHELL` when a desktop launch set it, otherwise the platform's usual login shell. */
const loginShell = (): string => process.env["SHELL"] || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");

const READ_REGISTRY =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; foreach ($scope in 'Machine','User') " +
  "{ [Console]::Out.Write([string][Environment]::GetEnvironmentVariable('Path', $scope) + [char]10) }";

const reloadFromRegistry = run(powershell, powershellArgs(READ_REGISTRY)).pipe(
  Effect.tap((output) =>
    Effect.sync(() => {
      const fresh = output.stdout
        .toString("utf8")
        .split("\n")
        .filter((value) => value !== "");
      // Without either value the `PATH` stays as it is.
      if (output.code !== 0 || fresh.length === 0) return;
      process.env["PATH"] = rebuiltPath(fresh.flatMap(splitPaths), process.env["PATH"] ?? "");
    }),
  ),
  Effect.asVoid,
  Effect.catch((error) => Effect.sync(() => log("WARN", "could not read the registry PATH", { why: messageOf(error) }))),
);

const reloadFromShell = Effect.suspend(() => pathFromShell(loginShell(), PRINT_PATH, 5000)).pipe(
  Effect.map((found) => {
    if (found !== null) loginPath = rebuiltPath(splitPaths(found), process.env["PATH"] ?? "");
  }),
);

/**
 * Looks for the `PATH` again, for a tool installed since m4code started or one that only the shell's startup files put
 * there. Windows reads the system and user `PATH` from the registry and uses it for this process and what it starts.
 * macOS and Linux ask the login shell.
 */
export const reloadPath: Effect.Effect<void> = WINDOWS ? reloadFromRegistry : reloadFromShell;

let firstRead: Promise<void> | null = null;

/**
 * Reads the `PATH` at most once per process, so probing for missing programs does not start a shell each time. Every
 * caller waits for that one read, so a lookup that runs before it is done gets its answer instead of a miss.
 */
export const ensureLoginPath: Effect.Effect<void> = Effect.suspend(() => {
  firstRead ??= Effect.runPromise(reloadPath);
  const reading = firstRead;
  return Effect.promise(() => reading);
});

/**
 * What to add to the environment of a program so that it has the login shell's `PATH`. A program may need others from
 * the same folders, like `npx` needing `node` from nvm, even when the program itself is on the minimal `PATH`. Windows
 * programs inherit the `PATH` `reloadPath` sets for this process.
 */
export const loginPathEnv: Effect.Effect<{ readonly PATH?: string }> = WINDOWS
  ? Effect.succeed({})
  : Effect.map(ensureLoginPath, () => (loginPath === null ? {} : { PATH: loginPath }));
