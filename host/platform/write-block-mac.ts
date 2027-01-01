/** The write block on macOS: `sandbox-exec`, with rules in the sandbox's own language. */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { failure } from "../base/errors.ts";
import type { Backend, BlockRequest, StartingWith } from "./write-block.ts";

const SANDBOX = "/usr/bin/sandbox-exec";

/** What package managers keep between projects. Named one by one: `~/.cache` and `~/Library/Caches` hold anything. */
export const PACKAGE_CACHES = [
  ".npm",
  ".bun/install",
  ".cargo/registry",
  ".cargo/git",
  ".gradle/caches",
  ".m2/repository",
  ".cache/gh",
  ".cache/node",
  ".cache/pip",
  ".cache/pnpm",
  ".cache/uv",
  ".cache/vite-plus",
  ".local/share/pnpm/store",
  ".local/share/uv",
  ".local/state/gh",
  ".local/state/pnpm",
  "Library/pnpm/store",
  "Library/Caches/bun",
  "Library/Caches/electron",
  "Library/Caches/electron-builder",
  "Library/Caches/go-build",
  "Library/Caches/ms-playwright",
  "Library/Caches/node-gyp",
  "Library/Caches/pip",
  "Library/Caches/pnpm",
  "Library/Caches/Yarn",
  "go/pkg",
];

/** The user's login keychain, for an agent that renews its sign-in there: macOS has the program itself replace the file,
 * through one of the same start, under a lock beside it. The folder's other keychains stay closed. */
export function loginKeychain(home: string): StartingWith[] {
  const folder = join(home, "Library", "Keychains");
  return [{ prefix: join(folder, "login.keychain-db") }, { prefix: join(folder, ".fl") }];
}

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

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const linkRefused = (link: string) =>
  failure(`m4code can't keep this session's writes in its project while “${link}” is a symlink. Replace it with a real folder or file, or turn off “Only write in this project”.`);

/** Canonicalizes parent directories without following a symlink at the leaf, so a planted leaf symlink can't widen rules. */
function realParent(path: string): string {
  const full = resolve(path);
  const parent = dirname(full);
  return parent === full ? full : join(real(parent), basename(full));
}

const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

const quoted = (path: string): string => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const filter = (path: string | StartingWith): string =>
  typeof path === "string" ? `(subpath ${quoted(realParent(path))})` : `(prefix ${quoted(realParent(path.prefix))})`;

/** For deny rules, covers both the lexical path (unlinking a symlink) and its resolved target (writing through it). */
function denyFilters(paths: readonly (string | StartingWith)[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    out.add(filter(path));
    if (typeof path === "string") {
      const target = real(path);
      if (target !== realParent(path)) out.add(`(subpath ${quoted(target)})`);
    } else {
      const target = real(path.prefix);
      if (target !== realParent(path.prefix)) out.add(`(prefix ${quoted(target)})`);
    }
  }
  return [...out];
}

const rule = (what: string, paths: readonly (string | StartingWith)[]): string[] => (paths.length === 0 ? [] : [`(${what} ${paths.map(filter).join(" ")})`]);

const denyRule = (what: string, paths: readonly (string | StartingWith)[]): string[] => {
  const filters = denyFilters(paths);
  return filters.length === 0 ? [] : [`(${what} ${filters.join(" ")})`];
};

const pinRule = (paths: readonly string[]): string[] =>
  paths.length === 0 ? [] : [`(deny file-write-unlink ${paths.map((path) => `(literal ${quoted(path)})`).join(" ")})`];

/** Every ancestor directory of `path` that sits inside one of `roots` (inclusive), so renaming it can't move a denied path out of its rule. */
function ancestorsWithin(path: string | StartingWith, roots: readonly string[]): string[] {
  const raw = typeof path === "string" ? path : path.prefix;
  const starts = new Set([dirname(realParent(raw)), dirname(real(raw))]);
  const out: string[] = [];
  for (const start of starts) {
    for (let at = start; ; at = dirname(at)) {
      if (roots.some((root) => within(at, root))) out.push(at);
      if (dirname(at) === at) break;
    }
  }
  return out;
}

/** m4code's credentials: the host's own token, the database with other computers' tokens, and the window's storage. */
function credentials(data: string, home: string): (string | StartingWith)[] {
  const support = join(home, "Library", "Application Support");
  const folders = new Set([data, join(support, "m4code", "v1"), join(support, "m4code-Dev", "v1")]);
  return [
    ...[...folders].flatMap((folder) => [join(folder, "host.json"), { prefix: join(folder, "state.sqlite") }, join(folder, "backups")]),
    join(support, "rocks.m4.code"),
    join(support, "rocks.m4.code.dev"),
    join(support, "rocks.m4.code.spike"),
  ];
}

/** The rules, in the sandbox's own language, where the last one that matches decides. */
export function rules({ project, repository, gitDir, data, files }: BlockRequest, scratch: string, home: string = homedir()): string {
  const bridgeReq = join(data, "bridge", "req");
  const bridgeRes = join(data, "bridge", "res");
  const attach = join(data, "attach");
  for (const required of [bridgeReq, bridgeRes, attach, ...(repository === null ? [] : [repository]), ...(gitDir ? [gitDir] : [])]) {
    if (isLink(required)) throw linkRefused(required);
  }
  const folder = real(project);
  const repoReal = repository === null ? null : real(repository);
  const gitDirReal = gitDir ? real(gitDir) : repoReal;
  const caches = PACKAGE_CACHES.map((path) => join(home, path)).filter((path) => !isLink(path));
  const allowed: (string | StartingWith)[] = [
    "/dev",
    ...userCaches(),
    ...caches,
    ...files.state,
    // How m4code's tools reach the host: requests, answers and links, as files.
    bridgeReq,
    bridgeRes,
    attach,
    ...(repoReal === null ? [] : [repoReal]),
    folder,
    scratch,
  ];
  const allowedDirs = allowed.flatMap((entry) => (typeof entry === "string" && entry !== "/dev" ? [real(entry)] : []));
  const gitKept: (string | StartingWith)[] = repoReal === null
    ? []
    : [
        join(repoReal, "hooks"),
        { prefix: join(repoReal, "config") },
        ...(gitDirReal !== null && gitDirReal !== repoReal
          ? [{ prefix: join(gitDirReal, "config") }, join(gitDirReal, "commondir"), join(gitDirReal, "gitdir"), join(folder, ".git")]
          : []),
      ];
  const secret = credentials(data, home);
  // Someone whose project is inside an agent's own settings means to change only that project, not sibling settings.
  const projectInSettings = files.settings.some((path) => within(folder, real(path)));
  const pinned = [
    ...new Set([
      ...allowedDirs,
      ...(gitDirReal === null ? [] : [gitDirReal]),
      ...[...files.settings, ...gitKept, ...secret].flatMap((entry) => ancestorsWithin(entry, allowedDirs)),
    ]),
  ];
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    ...rule("allow file-write*", allowed),
    ...denyRule("deny file-write*", files.settings),
    ...(projectInSettings ? [`(allow file-write* (subpath ${quoted(folder)}))`] : []),
    ...denyRule("deny file-write*", gitKept),
    ...pinRule(pinned),
    ...denyRule("deny file-read* file-write*", secret),
    // Another program could write for it: an app it opens or scripts, or a job it leaves with the system.
    "(deny lsopen)",
    "(deny appleevent-send)",
    "(deny job-creation)",
    // Another session's environment holds the secret its tools identify themselves with.
    '(deny sysctl-read (sysctl-name "kern.procargs2"))',
  ].join("\n");
}

let cachedUserCaches: string[] | null = null;

/** macOS's own per-user cache folder, which its compilers and frameworks write to. */
function userCaches(): string[] {
  if (cachedUserCaches !== null) return cachedUserCaches;
  try {
    cachedUserCaches = [execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8", timeout: 5_000 }).trim()].filter(Boolean);
  } catch {
    cachedUserCaches = [];
  }
  return cachedUserCaches;
}

export const mac: Backend = {
  // Short, as programs make sockets in it, and a socket's path may be no longer than 104 bytes.
  scratchRoot: "/private/tmp",
  available: () => existsSync(SANDBOX),
  ready: (request, scratch) => {
    const profile = rules(request, scratch);
    return { env: {}, wrap: ({ program, args, ...rest }) => ({ ...rest, program: SANDBOX, args: ["-p", profile, program, ...args] }), close: () => undefined };
  },
};
