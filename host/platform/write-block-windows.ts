/**
 * The write block on Windows: Microsoft's MXC ProcessContainer, started through its own `wxc-exec.exe` with a policy
 * file. What the program may write, read only or not see at all is a list of real paths.
 *
 * Three things MXC does not do itself, all found by trying them:
 * - A rule holds for its place in its parent folder, not for the path: a program that may rename a folder above it can
 *   build the path anew, free of the rule. So for each such folder an empty file is held open, which Windows lets nobody
 *   rename past.
 * - A rule on a link holds what it points to, not the link itself, so a protected link that could be replaced is refused.
 * - A program can't make a junction, but it can make a directory symlink, also in place of a folder it was given, and
 *   move junctions where it may write. The next block would follow such a link, so a writable folder that may have been
 *   swapped for one is refused.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, release, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { failure } from "../base/errors.ts";
import { defaultDataDirFor } from "../datadir.ts";
import { invocation } from "./command.ts";
import { which } from "./find.ts";
import { powershell, powershellArgs } from "./powershell.ts";
import { processRunning } from "./process.ts";
import { PACKAGE_CACHES } from "./write-block-mac.ts";
import type { Backend, BlockRequest, Program } from "./write-block.ts";

/** Windows 11 24H2, the first with the container MXC needs. */
const OLDEST_BUILD = 26100;

/** How long a policy file stays. `wxc-exec` reads it as it starts, and it holds the program's whole environment. */
const POLICY_MS = 60_000;

/** libuv's flag for "nobody else may open this", which `fs.constants` leaves out. */
const EXCLUSIVE = 0x1000_0000;

/** A program can't be started from inside the app's archive, only from the copy beside it. */
export const unpacked = (path: string): string => path.replace(/([\\/])app\.asar(?=[\\/])/, "$1app.asar.unpacked");

/** Where `wxc-exec.exe` is, or null when this install has none. */
export function wxcExec(): string | null {
  if (process.platform !== "win32") return null;
  try {
    const root = dirname(createRequire(import.meta.url).resolve("@microsoft/mxc-sdk/package.json"));
    const path = unpacked(join(root, "bin", process.arch === "arm64" ? "arm64" : "x64", "wxc-exec.exe"));
    return existsSync(path) ? path : null;
  } catch {
    return null;
  }
}

/** Whether MXC itself says this computer can do everything the policy asks for. */
function available(): boolean {
  if (Number(release().split(".")[2]) < OLDEST_BUILD) return false;
  const exe = wxcExec();
  if (exe === null) return false;
  try {
    const found = JSON.parse(execFileSync(exe, ["--probe"], { encoding: "utf8", timeout: 20_000, windowsHide: true })) as { tier?: string; probes?: Record<string, unknown> };
    return found.tier === "base-container" && found.probes?.["baseContainerSupportsDenyPaths"] === true && found.probes["baseContainerSupportsIngressHostLoopbackAllow"] === true;
  } catch {
    return false;
  }
}

export interface Drive {
  readonly root: string;
  readonly type: string;
  readonly format: string;
}

let drives: readonly Drive[] | null = null;

/** The drives, asked of Windows once, and again when a path is on one not seen yet. */
function driveOf(path: string): Drive | undefined {
  const find = () => drives?.find((drive) => path.toLowerCase().startsWith(drive.root.toLowerCase()));
  if (find() === undefined) {
    const out = execFileSync(powershell, powershellArgs("[IO.DriveInfo]::GetDrives() | Where-Object IsReady | ForEach-Object { $_.Name + '|' + $_.DriveType + '|' + $_.DriveFormat }"), { encoding: "utf8", timeout: 20_000, windowsHide: true });
    drives = out.split(/\r?\n/).flatMap((line) => {
      const [root, type, format] = line.split("|");
      return root && type && format ? [{ root, type, format }] : [];
    });
  }
  return find();
}

/** Why the rules can't be trusted to hold at `path`, or null when they can. */
export function unholdable(path: string, drive: Drive | undefined): string | null {
  if (path.startsWith("\\\\")) return "is on a network share";
  if (drive === undefined) return "is on a drive m4code can't identify";
  if (drive.type !== "Fixed") return `is on a ${drive.type.toLowerCase()} drive`;
  return drive.format === "NTFS" || drive.format === "ReFS" ? null : `is on a ${drive.format} drive`;
}

const whyNot = (path: string): string | null => unholdable(path, path.startsWith("\\\\") ? undefined : driveOf(path));

/** The real path, which is what the system compares: a link in the part that exists is followed. */
function real(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : join(real(parent), basename(full));
  }
}

const folded = (path: string): string => (path.endsWith(sep) ? path : path + sep).toLowerCase();
const within = (path: string, folder: string): boolean => folded(path).startsWith(folded(folder));
const strictlyWithin = (path: string, folder: string): boolean => within(path, folder) && folded(path) !== folded(folder);

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether the link is a junction, which nothing inside the container can make. */
const isJunction = (path: string): boolean => /0xa0000003/i.test(execFileSync("fsutil", ["reparsepoint", "query", path], { encoding: "utf8", timeout: 10_000, windowsHide: true }));

/** The link on the way to a writable folder that an earlier program could have put there, or null. */
function planted(path: string, writable: readonly string[]): string | null {
  const full = resolve(path);
  for (let at = full; dirname(at) !== at; at = dirname(at)) {
    if (!isLink(at)) continue;
    const parent = real(dirname(at));
    // Where it may write it makes symlinks and moves junctions, and it can replace a folder it was given by a symlink.
    if (writable.some((folder) => within(parent, folder)) || (at === full && !isJunction(at))) return at;
  }
  return null;
}

const linkRefused = (link: string) =>
  failure(`m4code can't keep this session's writes in its project while “${link}” is a link that a program could have put there. Replace it with a real folder or file, or turn off “Only write in this project”.`);

/** Refuses a protected path that goes through a link the program could swap for a folder of its own. */
function refuseLinks(path: string, writable: readonly string[]): void {
  for (let at = resolve(path); dirname(at) !== at; at = dirname(at)) {
    if (!isLink(at)) continue;
    const parent = real(dirname(at));
    if (writable.some((folder) => within(parent, folder))) throw linkRefused(at);
  }
}

/** What package managers keep between projects, in the profile and in `%LOCALAPPDATA%`. */
function caches(home: string, local: string, project: string): { paths: string[]; env: Record<string, string> } {
  // Inside the container `%LOCALAPPDATA%` is the container's own, so the tools are told where theirs are.
  const moved: [string, string][] = [
    ["npm_config_cache", "npm-cache"],
    ["PIP_CACHE_DIR", "pip\\Cache"],
    ["UV_CACHE_DIR", "uv\\cache"],
    ["GOCACHE", "go-build"],
    ["YARN_CACHE_FOLDER", "Yarn\\Cache"],
    ["ELECTRON_CACHE", "electron\\Cache"],
    ["ELECTRON_BUILDER_CACHE", "electron-builder\\Cache"],
    ["PLAYWRIGHT_BROWSERS_PATH", "ms-playwright"],
    ["npm_config_devdir", "node-gyp\\Cache"],
    ["COREPACK_HOME", "node\\corepack"],
    ["npm_config_store_dir", "pnpm\\store"],
    ["pnpm_config_store_dir", "pnpm\\store"],
  ];
  const env: Record<string, string> = {};
  const set = new Map(Object.entries(process.env).map(([name, value]) => [name.toLowerCase(), value]));
  const paths = PACKAGE_CACHES.filter((path) => !path.startsWith("Library/")).map((path) => join(home, path));
  for (const [name, path] of moved) {
    // One the user has chosen stays theirs, and stays writable if it can be held.
    const existing = set.get(name.toLowerCase());
    if (existing !== undefined) {
      if (existing.trim() !== "") paths.push(existing);
      continue;
    }
    env[name] = join(local, path);
    paths.push(env[name]);
  }
  // pnpm keeps a store of its own on each drive a project is on.
  paths.push(join(real(project).slice(0, 3), ".pnpm-store"));
  return { paths, env };
}

/** An agent's state as paths. A prefix can't be a rule, so it becomes the names known to be used and those there now. */
function statePaths(files: BlockRequest["files"], home: string): { folders: string[]; names: string[] } {
  const library = join(home, "Library");
  const folders: string[] = [];
  const names = files.state.flatMap((entry) => {
    const path = typeof entry === "string" ? entry : entry.prefix;
    // Where macOS keeps such things. Nothing here does, and granting it would mean making the folders.
    if (within(resolve(path), library)) return [];
    if (typeof entry === "string") {
      // A rule can't let a program make a folder whose own parent is missing.
      if (!existsSync(path)) mkdirSync(path, { recursive: true });
      folders.push(path);
      return [];
    }
    if (!existsSync(dirname(path))) return [];
    const name = basename(path).toLowerCase();
    const there = readdirSync(dirname(path)).filter((other) => other.toLowerCase().startsWith(name));
    return [path, `${path}.lock`, `${path}.backup`, ...there.map((other) => join(dirname(path), other))];
  });
  return { folders, names };
}

/** m4code's credentials: the host's own token, the database with other computers' tokens, and the window's storage. */
function credentials(data: string, home: string, env: NodeJS.ProcessEnv): string[] {
  const roaming = env["APPDATA"] || join(home, "AppData", "Roaming");
  const local = env["LOCALAPPDATA"] || join(home, "AppData", "Local");
  const folders = [data, defaultDataDirFor(false), defaultDataDirFor(true)];
  return [
    ...folders.flatMap((folder) => ["host.json", "state.sqlite", "state.sqlite-wal", "state.sqlite-shm", "state.sqlite-journal", "backups", "blocks"].map((name) => join(folder, name))),
    // The window's storage, and what the app before it kept.
    ...["rocks.m4.code", "rocks.m4.code.dev", "rocks.m4.code.spike"].flatMap((id) => [join(roaming, id), join(local, id)]),
  ];
}

interface Rules {
  readonly writable: readonly string[];
  readonly readonly: readonly string[];
  readonly denied: readonly string[];
  /** Folders that must not be renamed while the program runs. */
  readonly pinned: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** What the policy says. Makes the folders its rules need, and throws when they can't be made to hold. */
function rules({ project, repository, gitDir, data, files }: BlockRequest, scratch: string, home: string = homedir()): Rules {
  const folder = real(project);
  // A rule on a whole drive doesn't reach what is on it.
  if (dirname(folder) === folder) throw failure(`m4code can't keep this session's writes in its project when the project is a whole drive. Turn off “Only write in this project” to run it here.`);
  // The data folder too: a drive that can't be held would leave the credentials in it open.
  for (const path of [folder, ...(repository === null ? [] : [real(repository)]), real(data)]) {
    const why = whyNot(path);
    if (why !== null) throw failure(`m4code can't keep this session's writes in its project: “${path}” ${why}. Turn off “Only write in this project” to run it here.`);
  }
  const local = process.env["LOCALAPPDATA"] || join(home, "AppData", "Local");
  const cache = caches(home, local, folder);
  // The agent's tools, and what they build, all need a cache, but none needs one on a drive that can't be held.
  const held = cache.paths.filter((path) => whyNot(real(path)) === null);
  for (const path of Object.values(cache.env)) if (whyNot(real(path)) === null) mkdirSync(path, { recursive: true });
  const state = statePaths(files, home);
  for (const path of state.folders) {
    const why = whyNot(real(path));
    if (why !== null) throw failure(`m4code can't keep this session's writes in its project: the agent keeps its files in “${path}”, which ${why}.`);
  }
  const needed = [
    project,
    ...(repository === null ? [] : [repository]),
    scratch,
    ...state.folders,
    // How m4code's tools reach the host: requests, answers and links, as files.
    join(data, "bridge", "req"),
    join(data, "bridge", "res"),
    join(data, "attach"),
  ];
  const extra = [...state.names, ...held];
  const everywhere = [...needed, ...extra].map(real);
  for (const path of needed) {
    const link = planted(path, everywhere);
    if (link !== null) throw linkRefused(link);
  }
  // What the program can do without is left out instead.
  const writable = [...new Set([...needed, ...extra.filter((path) => planted(path, everywhere) === null)].map(real))];
  const repoReal = repository === null ? null : real(repository);
  const gitDirReal = gitDir ? real(gitDir) : repoReal;
  const gitKept = repoReal === null
    ? []
    : [
        join(repoReal, "hooks"),
        join(repoReal, "config"),
        join(repoReal, "config.lock"),
        join(repoReal, "config.worktree"),
        ...(gitDirReal !== null && folded(gitDirReal) !== folded(repoReal)
          ? [join(gitDirReal, "config"), join(gitDirReal, "config.lock"), join(gitDirReal, "config.worktree"), join(gitDirReal, "commondir"), join(gitDirReal, "gitdir"), join(folder, ".git")]
          : []),
      ];
  // Someone whose project is inside an agent's own settings means to change only that project, not sibling settings:
  // `writable` holds the more-specific project folder, so keeping the settings folder in `readonly` still lets the project write.
  const kept = [...files.settings.filter((path) => folded(folder) !== folded(real(path))), ...gitKept];
  const secret = credentials(data, home, process.env);
  for (const path of [...kept, ...secret]) refuseLinks(path, writable);
  // A rule whose parent folder is missing is silently not there, or stops the start.
  const protect = (paths: readonly string[]): string[] => [
    ...new Set(
      paths.flatMap((path) => {
        const at = real(path);
        if (whyNot(at) !== null) return [];
        mkdirSync(dirname(at), { recursive: true });
        return [at];
      }),
    ),
  ];
  const [readonly, denied] = [protect(kept), protect(secret)];
  const pinned = [...new Set([...readonly, ...denied].map((path) => dirname(path)).filter((parent) => writable.some((root) => strictlyWithin(parent, root))))];
  const reading = [...new Set(["C:\\", ...fixedDrives()])];
  return { writable, readonly: [...reading, ...readonly], denied, pinned, env: { ...cache.env, M4CODE_DATA_DIR: data } };
}

function fixedDrives(): string[] {
  driveOf("C:\\");
  return (drives ?? []).filter((drive) => drive.type === "Fixed").map((drive) => drive.root);
}

const PIN = /^\.m4code-hold-(\d+)-[0-9a-f]{8}$/;
const POLICY = /^(\d+)-[0-9a-f]{8}\.json$/;

/** Removes what hosts that are gone left behind. */
function sweep(folder: string, name: RegExp): void {
  for (const entry of readdirSync(folder)) {
    const owner = name.exec(entry)?.[1];
    if (owner !== undefined && Number(owner) !== process.pid && !processRunning(Number(owner))) discard(join(folder, entry));
  }
}

function discard(path: string): void {
  try {
    rmSync(path, { force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // A later sweep gets it.
  }
}

const unique = (): string => `${process.pid}-${randomUUID().slice(0, 8)}`;

/** Holds each folder in place with a file of its own that only this process can open, so also remove. */
function pin(folders: readonly string[]): () => void {
  const held: [number, string][] = [];
  const release = () => {
    for (const [file, path] of held.splice(0)) {
      closeSync(file);
      discard(path);
    }
  };
  try {
    for (const folder of folders) {
      sweep(folder, PIN);
      const path = join(folder, `.m4code-hold-${unique()}`);
      held.push([openSync(path, constants.O_CREAT | constants.O_RDWR | EXCLUSIVE, 0o600), path]);
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

/** An argument as `CommandLineToArgvW` and the C runtime read it back. */
export function quoted(argument: string): string {
  if (argument.includes("\0")) throw new Error("An argument cannot hold a NUL character.");
  if (argument !== "" && !/[ \t\n\v"]/.test(argument)) return argument;
  // Backslashes count only before a quote, where each is doubled.
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** The one string Windows starts a program from. */
export function commandLine(program: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1];
  // Found here, as Windows would look in the folder it starts in first.
  const found = isAbsolute(program) ? program : which(program, path);
  if (found === null) throw new Error(`“${program}” was not found.`);
  const how = invocation(found, args);
  // `cmd.exe`'s arguments are quoted already.
  return [quoted(how.file), ...(how.verbatim ? how.args : how.args.map(quoted))].join(" ");
}

/** The whole environment as `NAME=value`, one of each name as Node picks it when it starts a program itself. */
function environment(env: NodeJS.ProcessEnv, home: string): string[] {
  const seen = new Set<string>();
  const all: NodeJS.ProcessEnv = { ...env };
  // The container refuses to start without these.
  for (const [name, fallback] of [["SYSTEMROOT", "C:\\Windows"], ["LOCALAPPDATA", join(home, "AppData", "Local")]] as const) {
    if (!Object.keys(all).some((key) => key.toUpperCase() === name && all[key] !== undefined)) all[name] = fallback;
  }
  return Object.keys(all)
    .sort()
    .flatMap((name) => {
      const value = all[name];
      const key = name.toUpperCase();
      if (value === undefined || name === "" || name.includes("=") || seen.has(key)) return [];
      seen.add(key);
      return [`${name}=${value}`];
    });
}

function policy(held: Rules, { program, args, env, cwd }: Program, home: string = homedir()) {
  return {
    version: "1.0.0",
    containment: "processcontainer",
    process: { commandLine: commandLine(program, args, env), cwd, env: environment(env, home) },
    filesystem: { readonlyPaths: held.readonly, readwritePaths: held.writable, deniedPaths: held.denied },
    // The block is about writes.
    network: { egress: { default: "allow" }, ingress: { default: "allow", hostLoopback: "allow" } },
    ui: { disable: false, clipboard: "none", injection: false },
  };
}

export const windows: Backend = {
  scratchRoot: tmpdir(),
  available,
  ready: (request, scratch) => {
    const exe = wxcExec();
    if (exe === null) throw new Error("wxc-exec.exe is missing.");
    const blocks = join(request.data, "blocks");
    mkdirSync(blocks, { recursive: true });
    sweep(blocks, POLICY);
    const held = rules(request, scratch);
    const release = pin(held.pinned);
    const written = new Map<string, NodeJS.Timeout>();
    const remove = (file: string) => {
      clearTimeout(written.get(file));
      written.delete(file);
      discard(file);
    };
    return {
      env: held.env,
      wrap: (program) => {
        // Another program held to the same folders may have swapped one since.
        for (const root of held.writable) if (isLink(root) || folded(real(root)) !== folded(root)) throw linkRefused(root);
        const file = join(blocks, `${unique()}.json`);
        writeFileSync(file, JSON.stringify(policy(held, program)), { mode: 0o600, flag: "wx" });
        written.set(file, setTimeout(() => remove(file), POLICY_MS).unref());
        return { program: exe, args: ["--config", file], env: program.env, cwd: program.cwd };
      },
      close: () => {
        for (const file of written.keys()) remove(file);
        release();
      },
    };
  },
};
