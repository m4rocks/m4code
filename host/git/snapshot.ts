/** Per-turn snapshots under `refs/m4code/<session>/` using a temporary index so the user's index and HEAD stay
 * untouched. */
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { Clock, Effect, type Scope } from "effect";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { safeFileStem } from "../datadir.ts";
import { disk } from "../platform/disk.ts";
import { git, gitMaybe, gitSucceeds } from "./exec.ts";
import { root as repoRoot } from "./root.ts";
import { changedFiles } from "./status.ts";

const { existsSync, lstatSync, readlinkSync } = disk;
const { rm, rmdir } = disk.promises;

/** Snapshots kept per session, newest first. */
const KEPT = 100;

/** Above this many stamped paths, a digest is skipped rather than stalling turn start. */
export const MAX_DIGEST_ENTRIES = 2_000;

const IDENTITY = {
  GIT_AUTHOR_NAME: "m4code",
  GIT_AUTHOR_EMAIL: "m4code@localhost",
  GIT_COMMITTER_NAME: "m4code",
  GIT_COMMITTER_EMAIL: "m4code@localhost",
} as const;

const prefix = (session: string) => `refs/m4code/${safeFileStem(session)}`;

let nextIndex = 0;

/** An index file of our own, removed with the scope. */
const temporaryIndex: Effect.Effect<string, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => join(tmpdir(), `m4code-index-${process.pid}-${nextIndex++}`)),
  (path) =>
    Effect.promise(async () => {
      await rm(path, { force: true }).catch(() => undefined);
      await rm(`${path}.lock`, { force: true }).catch(() => undefined);
    }),
);

/** The working tree root holding `cwd`, read from `.git` where that finds one; git is asked only when it does not. */
const topLevel = (cwd: string): Effect.Effect<string, Failure> => repoRoot(cwd);

const missingCode = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

/** One path of a status record, or null when its stamp cannot be taken safely (a directory, submodule, unreadable
 * file, non-UTF-8 path, or one missing when the status does not say it was deleted or renamed away). A path git reports
 * missing for a deletion or rename source is marked as such without failing the digest. */
export function stampPath(root: string, code: string, role: string, path: string): string | null {
  if (path.includes("\uFFFD")) return null;
  const full = resolve(root, path);
  try {
    const meta = lstatSync(full, { bigint: true });
    if (!meta.isFile() && !meta.isSymbolicLink()) return null;
    let target = "";
    if (meta.isSymbolicLink()) {
      try {
        target = `\t->${readlinkSync(full)}`;
      } catch {
        return null;
      }
    }
    return `${code}\t${role}\t${path}\t${meta.mode}:${meta.size}:${meta.mtimeNs}:${meta.ctimeNs}${target}`;
  } catch (error) {
    if (missingCode(error)) {
      const expected = code.includes("D") || (role === "from" && code.includes("R"));
      return expected ? `${code}\t${role}\t${path}\tmissing` : null;
    }
    return null;
  }
}

/** Whether git lists an index entry whose changes status cannot be trusted: assume-unchanged (lowercase tag) or
 * skip-worktree (`S`). */
function hiddenIndexEntries(tracked: string): boolean {
  for (const entry of tracked.split("\0")) {
    if (entry === "") continue;
    const tag = entry.charAt(0);
    if (entry.charAt(1) !== " " || tag === "S" || (tag >= "a" && tag <= "z")) return true;
  }
  return false;
}

/**
 * A lightweight digest of HEAD and the working tree: `rev-parse HEAD`, `status --porcelain=v1 -z --untracked-files=all`
 * with raw paths, and each listed path's mode, size, modification and change times, plus a link's target. `null` when no
 * safe digest can be taken (not a repository, git fails, or a listed entry is a directory, submodule or unreadable file),
 * which is never a match.
 */
export const worktreeDigest = (cwd: string): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const root = yield* topLevel(cwd);
    const head = (yield* gitMaybe(root, ["rev-parse", "HEAD"]))?.trim() ?? "";
    const status = yield* gitMaybe(root, [
      "-c",
      "core.quotePath=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    if (status === null) return null;
    const tracked = yield* gitMaybe(root, ["-c", "core.quotePath=false", "ls-files", "-v", "-z"]);
    if (tracked === null || hiddenIndexEntries(tracked)) return null;
    const stamped: string[] = [];
    for (const [code, path, from] of changedFiles(status)) {
      if (stamped.length >= MAX_DIGEST_ENTRIES) return null;
      const own = stampPath(root, code, "path", path);
      if (own === null) return null;
      stamped.push(own);
      if (from !== null) {
        if (stamped.length >= MAX_DIGEST_ENTRIES) return null;
        const source = stampPath(root, code, "from", from);
        if (source === null) return null;
        stamped.push(source);
      }
    }
    return `${head}\0${stamped.join("\n")}`;
  }).pipe(Effect.orElseSucceed(() => null));

/** Save the working tree of the repository at `cwd` as a snapshot of `session`, returning the commit id. */
export const take = (cwd: string, session: string): Effect.Effect<string, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* topLevel(cwd);
      const env = { GIT_INDEX_FILE: yield* temporaryIndex, ...IDENTITY };
      const run = (args: readonly string[]) => git(root, args, { env });
      const head = (yield* gitMaybe(root, ["rev-parse", "--verify", "-q", "HEAD"], { env }))?.trim() ?? null;
      if (head !== null) yield* run(["read-tree", head]);
      yield* run(["add", "-A", "."]);
      const tree = (yield* run(["write-tree"])).trim();
      const parent = head === null ? [] : ["-p", head];
      const commit = (yield* run(["commit-tree", tree, "-m", "m4code snapshot", ...parent])).trim();
      yield* run(["update-ref", `${prefix(session)}/${yield* Clock.currentTimeMillis}`, commit]);
      yield* forgetOld(root, session);
      return commit;
    }),
  );

const forgetOld = (root: string, session: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const refs = yield* gitMaybe(root, ["for-each-ref", "--sort=-refname", "--format=%(refname)", prefix(session)]);
    const old = (refs ?? "").split("\n").filter((name) => name !== "").slice(KEPT);
    if (old.length === 0) return;
    yield* gitMaybe(root, ["update-ref", "--stdin"], { input: old.map((name) => `delete ${name}\n`).join("") });
  });

/** Delete every snapshot of `session`, as it is deleted. Older versions kept each one under a name of its own,
 * `<session>-<turn>`. */
export const forget = (cwd: string, session: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const root = yield* topLevel(cwd);
    const own = prefix(session);
    const refs = yield* git(root, ["for-each-ref", "--format=delete %(refname)", own, `${own}-*/*`]);
    if (refs.trim() !== "") yield* git(root, ["update-ref", "--stdin"], { input: refs });
  }).pipe(Effect.ignore);

/** What changed in the working tree since `snapshot`, untracked files included, without touching the user's index.
 * `context` is the lines kept around each change; `binary` carries binary files' bytes, which only applying needs. */
export const capture = (cwd: string, snapshot: string, { context = 3, binary = true } = {}): Effect.Effect<string, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* topLevel(cwd);
      const env = { GIT_INDEX_FILE: yield* temporaryIndex };
      yield* git(root, ["read-tree", snapshot], { env });
      yield* git(root, ["add", "-A", "--intent-to-add", "."], { env });
      return yield* git(
        root,
        ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", ...(binary ? ["--binary"] : []), `-U${context}`, snapshot],
        { env },
      );
    }),
  );

interface FilePatch {
  old: string | null;
  new: string | null;
  text: string;
}

const ESCAPES: Readonly<Record<string, number>> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 };

/** The path at the start of a diff header, quoted or not, and what follows a quoted one. */
function headerPath(text: string, side: string): [string, string] | null {
  if (!text.startsWith('"')) return text.startsWith(`${side}/`) ? [text.slice(2), ""] : null;
  const bytes = Buffer.from(text.slice(1));
  const out: number[] = [];
  let i = 0;
  for (;;) {
    const byte = bytes[i];
    if (byte === undefined) return null;
    if (byte === 34) break;
    if (byte !== 92) {
      out.push(byte);
      i += 1;
      continue;
    }
    const escaped = bytes[i + 1];
    if (escaped === undefined) return null;
    i += 2;
    const letter = String.fromCharCode(escaped);
    if (letter >= "0" && letter <= "3") {
      const digits = bytes.toString("latin1", i, i + 2);
      if (!/^[0-7]{2}$/.test(digits)) return null;
      i += 2;
      out.push(parseInt(`${letter}${digits}`, 8));
    } else {
      out.push(ESCAPES[letter] ?? escaped);
    }
  }
  let path: string;
  try {
    path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(out));
  } catch {
    return null;
  }
  if (!path.startsWith(`${side}/`)) return null;
  return [path.slice(2), bytes.toString("utf8", i + 1)];
}

/** The path of a `---` or `+++` line: `undefined` when it cannot be read, null for `/dev/null`. */
function sidePath(value: string, side: string): string | null | undefined {
  const trimmed = value.replace(/\t+$/, "");
  if (trimmed === "/dev/null") return null;
  return headerPath(trimmed, side)?.[0];
}

function headerPaths(rest: string): [string | null, string | null] {
  if (rest.startsWith('"')) {
    const old = headerPath(rest, "a");
    if (!old) return [null, null];
    return [old[0], headerPath(old[1].trimStart(), "b")?.[0] ?? null];
  }
  // Without renames both halves name the same path, which may itself hold " b/".
  if (rest.startsWith("a/")) {
    const end = Math.floor(Math.max(0, rest.length - 5) / 2) + 2;
    const old = rest.slice(2, end);
    if (rest.slice(end) === ` b/${old}`) return [old, old];
    const split = rest.slice(2).lastIndexOf(" b/");
    if (split >= 0) return [rest.slice(2, 2 + split), rest.slice(2 + split + 3)];
  }
  return [null, null];
}

/** A patch cut into one part for each file, their text joining back into the patch. */
export function parseFilePatches(patch: string): { readonly files: readonly Readonly<FilePatch>[] } | { readonly error: string } {
  const out: FilePatch[] = [];
  let inHeader = false;
  // Not split on `\r\n`: a CRLF file's patch needs its carriage returns to apply.
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const file = out.at(-1);
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      const [old, next] = headerPaths(line.slice("diff --git ".length));
      out.push({ old, new: next, text: "" });
    } else if (inHeader && file) {
      if (line.startsWith("@@")) {
        inHeader = false;
      } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
        const before = line.startsWith("--- ");
        const path = sidePath(line.slice(4), before ? "a" : "b");
        if (path === undefined) return { error: `Cannot read the path in \`${line}\`.` };
        if (before) file.old = path;
        else file.new = path;
      }
    }
    const current = out.at(-1);
    if (current) current.text += `${line}\n`;
  }
  const lost = out.find((file) => file.old === null && file.new === null);
  if (lost) return { error: `Cannot tell which file this part of the checkpoint changes: ${lost.text.split("\n")[0] ?? ""}` };
  return { files: out };
}

const restoreFile = (root: string, before: string, path: string): Effect.Effect<void, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const gitPath = path.replaceAll("\\", "/");
      if (yield* gitSucceeds(root, ["cat-file", "-e", `${before}:${gitPath}`])) {
        const env = { GIT_INDEX_FILE: yield* temporaryIndex };
        yield* git(root, ["read-tree", before], { env });
        yield* git(root, ["checkout-index", "-f", "--", gitPath], { env });
        return;
      }
      const full = join(root, path);
      yield* Effect.tryPromise({
        try: async () => {
          if (existsSync(full)) await rm(full);
          for (let folder = dirname(full); folder !== root && folder !== dirname(folder); folder = dirname(folder)) {
            if (!(await rmdir(folder).then(() => true, () => false))) break;
          }
        },
        catch: (error) => failure(messageOf(error), error),
      });
    }),
  );

const APPLY = ["apply", "--reverse", "--whitespace=nowarn", "-"];

/** Restore files touched by a turn: reverse-apply cleanly where possible, falling back to snapshot checkout on
 * conflicts. Answers the files that took the fallback. */
export const restore = (cwd: string, before: string, patch: string): Effect.Effect<readonly string[], Failure> =>
  Effect.gen(function* () {
    if (patch.trim() === "") return [];
    const root = yield* topLevel(cwd);
    const refused = yield* git(root, APPLY, { input: patch }).pipe(
      Effect.as(null),
      Effect.catch((error) => Effect.succeed(error)),
    );
    if (refused === null) return [];
    if (!(yield* gitSucceeds(root, ["cat-file", "-e", `${before}^{commit}`]))) return yield* refused;
    const parsed = parseFilePatches(patch);
    if ("error" in parsed) return yield* failure(parsed.error);
    if (parsed.files.length === 0) return yield* refused;
    const fallback: string[] = [];
    for (const file of parsed.files) {
      if (yield* gitSucceeds(root, APPLY, { input: file.text })) continue;
      const path = (file.new ?? file.old) as string;
      yield* restoreFile(root, before, path);
      fallback.push(path);
    }
    return fallback;
  });
