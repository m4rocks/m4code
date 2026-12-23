/**
 * Diffs of a checkout. A diff carries the text each side of a file holds (`FileDiff.old` and `.new`), so a client can
 * lay the two out itself. Binary files, and files too large to send, carry neither. Paths are relative to the
 * repository root, so a session working in a subfolder and a client at the root name a file the same way.
 */
import { join } from "node:path";

import { Effect } from "effect";

import type { Checkpoint } from "@/protocol/Checkpoint";
import type { FileDiff } from "@/protocol/FileDiff";

import { type Failure, refuse, type RpcError } from "../base/errors.ts";
import { gitMaybe, readBlobs } from "./exec.ts";
import { gitLimited } from "./limit.ts";
import { byBytes } from "./order.ts";
import { reviewDiff } from "./review.ts";
import { root } from "./root.ts";
import { fileDiff, MISSING, readText, sameText, type Side, worktreeSide } from "./sides.ts";
import { exists } from "./status.ts";

/** What a diff compares: the index against HEAD (`staged`), the working tree against the index (`unstaged`) or a commit
 * (`since`), both with the files git has never seen, or two commits (`between`). */
export type Range =
  | { readonly kind: "staged" }
  | { readonly kind: "unstaged" }
  | { readonly kind: "since"; readonly rev: string }
  | { readonly kind: "between"; readonly before: string; readonly after: string };

/** Where one side's text is read from: the working tree, or an object named by a prefix (`rev:` or `:`). */
type From = "worktree" | { readonly rev: string };

function sources(range: Range): { args: string[]; from: From; to: From; untracked: boolean } {
  switch (range.kind) {
    case "staged":
      return { args: ["--cached"], from: { rev: "HEAD" }, to: { rev: "" }, untracked: false };
    case "unstaged":
      return { args: [], from: { rev: "" }, to: "worktree", untracked: true };
    case "since":
      return { args: [range.rev], from: { rev: range.rev }, to: "worktree", untracked: true };
    case "between":
      return { args: [range.before, range.after], from: { rev: range.before }, to: { rev: range.after }, untracked: false };
  }
}

/** Every file `range` changes in the repository at `tree`, and the text each side holds. */
export const diffs = (tree: string, range: Range, only: string | null): Effect.Effect<FileDiff[], Failure> =>
  Effect.gen(function* () {
    const { args, from, to, untracked } = sources(range);
    const paths = only === null ? null : [only];
    const [listing, others] = yield* Effect.all(
      [
        gitLimited(tree, ["-c", "core.quotePath=false", "diff", "--name-status", "-z", "--no-color", "--no-ext-diff", ...args], paths),
        untracked ? untrackedFiles(tree, paths) : Effect.succeed([]),
      ],
      { concurrency: 2 },
    );
    const changed = parseNameStatus(listing);
    const newFiles = new Set(others);
    const known = new Set(changed.map(([, path]) => path));
    const added = [...newFiles].filter((path) => !known.has(path)).sort(byBytes);

    // Every object either side needs, from one process.
    const specs: string[] = [];
    for (const [old, path] of changed) {
      if (from !== "worktree") specs.push(`${from.rev}:${old ?? path}`);
      if (to !== "worktree") specs.push(`${to.rev}:${path}`);
    }
    const blobs = yield* readBlobs(tree, specs);
    const objects = new Map(specs.map((spec, i) => [spec, blobs[i] ?? null]));
    const side = (source: From, path: string): Effect.Effect<Side> => {
      if (source === "worktree") return Effect.promise(() => worktreeSide(join(tree, path)));
      const bytes = objects.get(`${source.rev}:${path}`);
      // Git says nothing is there on that side; a file added or deleted reads the same way.
      return Effect.succeed(bytes ? readText(bytes) : MISSING);
    };
    let files = yield* Effect.forEach(
      changed,
      ([old, path]) => Effect.map(Effect.all([side(from, old ?? path), side(to, path)]), ([a, b]) => fileDiff(path, old, a, b)),
      { concurrency: 16 },
    );
    if (untracked) {
      // A checkpoint holds the untracked files of its time, which git lists as deleted since its index never had them.
      // Those are in `files` already, and read the same on both sides when nothing touched them.
      const binaries = files.filter((file) => file.binary && newFiles.has(file.path)).map((file) => file.path);
      const unchanged = yield* sameBlobs(tree, from, binaries);
      // Git stores a CRLF file with LF where it is set to, so the endings alone are no change.
      files = files.filter((file) => !newFiles.has(file.path) || (file.binary ? !unchanged.has(file.path) : !sameText(file.old, file.new)));
      const rest = yield* Effect.forEach(
        added,
        (path) => Effect.map(side("worktree", path), (next) => fileDiff(path, null, MISSING, next)),
        { concurrency: 16 },
      );
      files = [...files, ...rest];
    }
    return files.sort((a, b) => byBytes(a.path, b.path));
  });

/** `git diff --name-status -z`: the status letter, then the path; a rename or copy names the old path first. */
function parseNameStatus(listing: string): [string | null, string][] {
  const entries = listing.split("\0").filter((entry) => entry !== "");
  const files: [string | null, string][] = [];
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const [status, path] = [entries[i] as string, entries[i + 1] as string];
    if (status.startsWith("R") || status.startsWith("C")) files.push([path, entries[++i + 1] ?? ""]);
    else files.push([null, path]);
  }
  return files;
}

/** Files git has never seen, which a diff against the working tree shows as new. */
const untrackedFiles = (tree: string, only: readonly string[] | null): Effect.Effect<string[], Failure> =>
  Effect.map(gitLimited(tree, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"], only), (listing) =>
    listing.split("\0").filter((path) => path !== ""),
  );

/** Which of `paths` the working tree still holds as commit `from` has them, for files whose text is not read. */
const sameBlobs = (tree: string, from: From, paths: readonly string[]): Effect.Effect<ReadonlySet<string>> =>
  Effect.gen(function* () {
    const same = new Set<string>();
    if (from === "worktree" || from.rev === "" || paths.length === 0) return same;
    const present: string[] = [];
    for (const path of paths) if (yield* Effect.promise(() => exists(join(tree, path)))) present.push(path);
    // Their line protocols take neither a line break nor, for `hash-object`, a leading quote.
    const plain = present.filter((path) => !path.includes("\n") && !path.startsWith('"'));
    if (plain.length === 0) return same;
    const [was, is] = yield* Effect.all(
      [
        gitMaybe(tree, ["cat-file", "--batch-check=%(objectname)"], { input: plain.map((path) => `${from.rev}:${path}\n`).join("") }),
        gitMaybe(tree, ["hash-object", "--stdin-paths"], { input: plain.map((path) => `${path}\n`).join("") }),
      ],
      { concurrency: 2 },
    );
    if (was === null || is === null) return same;
    const [before, now] = [was.split("\n"), is.split("\n")];
    plain.forEach((path, i) => {
      if (before[i]?.trim() === now[i]?.trim()) same.add(path);
    });
    return same;
  });

/** The snapshot a turn started from and the one the next turn started from. The latest turn has no next one: its
 * changes are still in the working tree. */
export function checkpointSpan(checkpoints: readonly Checkpoint[], ordinal: number): [string, string | null] | null {
  const at = checkpoints.findIndex((checkpoint) => checkpoint.ordinal === ordinal);
  if (at < 0) return null;
  return [(checkpoints[at] as Checkpoint).gitRef, checkpoints[at + 1]?.gitRef ?? null];
}

const noCheckpoint = () => refuse("not_found", "No such checkpoint.");

/** `git.diff`. `only` is a path `checkDiffPath` accepted. */
export const diffFiles = (options: {
  readonly cwd: string;
  readonly only: string | null;
  readonly staged: boolean;
  readonly review: boolean;
}): Effect.Effect<FileDiff[], Failure> =>
  Effect.flatMap(root(options.cwd), (tree) =>
    options.review ? reviewDiff(tree, options.only) : diffs(tree, { kind: options.staged ? "staged" : "unstaged" }, options.only),
  );

/** `git.checkpointDiff`: what one turn changed. */
export const checkpointDiff = (
  cwd: string,
  checkpoints: readonly Checkpoint[],
  ordinal: number,
): Effect.Effect<FileDiff[], Failure | RpcError> =>
  Effect.gen(function* () {
    const span = checkpointSpan(checkpoints, ordinal);
    if (span === null) return yield* noCheckpoint();
    const [before, after] = span;
    const range: Range = after === null ? { kind: "since", rev: before } : { kind: "between", before, after };
    return yield* diffs(yield* root(cwd), range, null);
  });

/** `git.checkpointFiles`: what restoring a checkpoint would touch, every file that differs from it now, whoever changed
 * it. */
export const checkpointFiles = (
  cwd: string,
  checkpoints: readonly Checkpoint[],
  ordinal: number,
): Effect.Effect<string[], Failure | RpcError> =>
  Effect.gen(function* () {
    const checkpoint = checkpoints.find((found) => found.ordinal === ordinal);
    if (!checkpoint) return yield* noCheckpoint();
    const files = yield* diffs(yield* root(cwd), { kind: "since", rev: checkpoint.gitRef }, null);
    return files.map((file) => file.path);
  });
