/** The review of what a commit would hold, and the check that a commit still matches what was reviewed. */
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import type { FileDiff } from "@/protocol/FileDiff";

import { type Failure, failure, messageOf, refuse, type RpcError } from "../base/errors.ts";
import { disk } from "../platform/disk.ts";
import { git, gitBytes, readBlobs } from "./exec.ts";
import { byBytes } from "./order.ts";
import { reviewPath } from "./paths.ts";
import { BINARY, fileDiff, MISSING, readText, type Side } from "./sides.ts";
import { exists } from "./status.ts";

const { copyFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } = disk.promises;

interface Entry {
  readonly path: string;
  readonly oldPath: string | null;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldId: string;
  readonly newId: string;
  readonly renamed: boolean;
}

const invalid = () => failure("Git returned an invalid review entry.");

function parseRaw(listing: string): Entry[] | null {
  const fields = listing.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const entries: Entry[] = [];
  for (let i = 0; i < fields.length; ) {
    const header = fields[i++] as string;
    const parts = header.slice(1).split(/\s+/).filter((part) => part !== "");
    const first = fields[i++];
    if (!header.startsWith(":") || parts.length !== 5 || first === undefined) return null;
    const [oldMode, newMode, oldId, newId, status] = parts as [string, string, string, string, string];
    const renamed = status.startsWith("R");
    const path = renamed ? fields[i++] : first;
    if (path === undefined) return null;
    entries.push({ path, oldPath: renamed ? first : null, oldMode, newMode, oldId, newId, renamed });
  }
  return entries;
}

/** A temporary folder for the index and objects of one preview. */
const scratch = Effect.acquireRelease(
  Effect.tryPromise({
    try: () => mkdtemp(join(tmpdir(), "m4code-review-")),
    catch: (error) => failure(`Could not create a temporary Git review directory: ${messageOf(error)}`, error),
  }),
  (folder) => Effect.promise(() => rm(folder, { recursive: true, force: true }).catch(() => undefined)),
);

/** Preview what git would put in a commit, with its normal filters and rename detection. Keeps the user's index intact,
 * including entries for force-added ignored files and sparse checkouts. */
export const reviewDiff = (tree: string, only: string | null): Effect.Effect<FileDiff[], Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* scratch;
      const where = yield* git(tree, ["rev-parse", "--path-format=absolute", "--git-path", "index", "--git-path", "objects"]);
      const [source, objects, ...more] = where.replace(/[\r\n]+$/, "").split(/\r?\n/);
      if (source === undefined || objects === undefined || more.length > 0) {
        return yield* failure("The Git object directory cannot be used for a review because its path contains a line break.");
      }
      const index = join(temp, "index");
      yield* Effect.tryPromise({
        try: async () => {
          try {
            const { atime, mtime } = await stat(source);
            await copyFile(source, index);
            // Git reads a file again when it changed in the same second as the index was written. A copy that looks newer
            // would hide such a change.
            await utimes(index, atime, mtime);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        },
        catch: (error) => failure(`Could not copy the Git index: ${messageOf(error)}`, error),
      });
      // Read existing objects from the repository, but discard all blobs created during the preview.
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(join(temp, "objects", "info"), { recursive: true });
          await writeFile(join(temp, "objects", "info", "alternates"), `${objects}\n`);
        },
        catch: (error) => failure(messageOf(error), error),
      });
      const env = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: join(temp, "objects") };
      yield* gitBytes(tree, ["add", "-A"], { env });
      // With no HEAD, git compares the index to the empty tree.
      const raw = yield* gitBytes(
        tree,
        ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--find-renames", "--no-ext-diff", "--ignore-submodules=none"],
        { env },
      );
      const listing = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
        catch: () => failure("The review contains a path that is not UTF-8."),
      });
      const all = parseRaw(listing);
      if (all === null) return yield* invalid();
      const within = (name: string) => only === null || name === only || name.startsWith(`${only}/`);
      const entries = all.filter((entry) => within(entry.path) || (entry.oldPath !== null && within(entry.oldPath)));

      // A diff describes text and absence, with no way to confirm a type or mode change.
      const supported = yield* Effect.forEach(entries, (entry) =>
        Effect.promise(async () => {
          const modes = `${entry.oldMode} ${entry.newMode}`;
          if (!["100644 100644", "100755 100755", "000000 100644", "100644 000000"].includes(modes)) return false;
          if (entry.oldPath !== null && (await exists(join(tree, entry.oldPath)))) return false;
          return !(entry.newMode === "000000" && (await exists(join(tree, entry.path))));
        }),
      );
      const ids = entries.flatMap((entry, i) =>
        supported[i]
          ? [[entry.oldMode, entry.oldId], [entry.newMode, entry.newId]].flatMap(([mode, id]) => (mode === "000000" ? [] : [id as string]))
          : [],
      );
      const blobs = yield* readBlobs(tree, ids, { env });
      const contents = new Map(ids.map((id, i) => [id, blobs[i] ?? null]));
      const files: FileDiff[] = [];
      for (const [i, entry] of entries.entries()) {
        const read = (mode: string, id: string): Side | null => {
          if (mode === "000000") return MISSING;
          const bytes = contents.get(id);
          return bytes ? readText(bytes) : null;
        };
        const old = supported[i] ? read(entry.oldMode, entry.oldId) : BINARY;
        const next = supported[i] ? read(entry.newMode, entry.newId) : BINARY;
        if (old === null || next === null) return yield* failure(`git cat-file failed: ${entry.path} could not be read`);
        files.push(fileDiff(entry.path, entry.oldPath, old, next));
      }
      return files.sort((a, b) => byBytes(a.path, b.path));
    }),
  );

const mismatch = () =>
  refuse("bad_request", "The commit paths must match the reviewed files, including both names of each rename.");

export const checkReviewPaths = (paths: readonly string[] | null, reviewed: readonly FileDiff[]): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    if (paths === null || paths.length === 0) return yield* mismatch();
    const expected = new Set<string>();
    for (const file of reviewed) {
      for (const path of file.oldPath === null ? [file.path] : [file.path, file.oldPath]) {
        const exact = yield* reviewPath(path);
        if (expected.has(exact)) return yield* mismatch();
        expected.add(exact);
      }
    }
    const actual = new Set(yield* Effect.forEach(paths, reviewPath));
    if (actual.size !== paths.length || actual.size !== expected.size || ![...actual].every((path) => expected.has(path))) {
      return yield* mismatch();
    }
  });

export const checkReview = (tree: string, reviewed: readonly FileDiff[]): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const latest = yield* reviewDiff(tree, null).pipe(Effect.mapError((error) => refuse("failed", error.message)));
    const byPath = new Map(latest.map((file) => [file.path, file]));
    const names = (file: FileDiff) => (file.oldPath === null ? [file.path] : [file.path, file.oldPath]);
    const changed = latest.flatMap(names);
    for (const file of reviewed) {
      const current = byPath.get(file.path);
      if (!current || file.oldPath !== current.oldPath || file.old !== current.old || file.new !== current.new) {
        return yield* refuse("conflict", `${file.path} changed since the review. Reload it before committing.`);
      }
      // Even a literal git pathspec matches a folder's descendants. This can happen when replacing a folder with a file
      // or the reverse.
      const descendants = names(file).some((path) => changed.some((other) => other.startsWith(`${path}/`)));
      if (file.binary || current.binary || descendants) {
        return yield* refuse("bad_request", `${file.path} has a change that cannot be verified from a text review.`);
      }
    }
  });
