/**
 * The change a review is of, and which reviews have already looked at it. Two reviews are of the same thing when the files
 * hold the same bytes, whatever each compared them with.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { git } from "../git/exec.ts";
import { capture, parseFilePatches } from "../git/snapshot.ts";
import type { FilePatch } from "./review-context.ts";

/** The change since the commit `base`, file by file, untracked files included. */
export const changedFiles = (folder: string, base: string, context: number): Effect.Effect<readonly FilePatch[], Failure> =>
  Effect.flatMap(capture(folder, base, { context, binary: false }), (patch) => {
    const parsed = parseFilePatches(patch);
    return "error" in parsed
      ? Effect.fail(failure(parsed.error))
      : Effect.succeed(parsed.files.map((file) => ({ path: (file.new ?? file.old) as string, text: file.text })));
  });

export const repositoryRoot = (folder: string): Effect.Effect<string, Failure> =>
  Effect.map(git(folder, ["rev-parse", "--show-toplevel"]), (out) => out.trim());

/** Files of a repository as they are now: each one's hash, or that it is gone. */
export interface Revision {
  readonly root: string;
  readonly files: ReadonlyMap<string, string>;
}

export const revisionOf = (root: string, paths: readonly string[]): Effect.Effect<Revision> =>
  Effect.map(
    Effect.forEach(
      paths,
      (path) =>
        Effect.promise(async (): Promise<[string, string]> => {
          const bytes = await readFile(join(root, path)).catch(() => null);
          return [path, bytes === null ? "gone" : createHash("sha256").update(bytes).digest("hex")];
        }),
      { concurrency: 16 },
    ),
    (files) => ({ root, files: new Map(files) }),
  );

interface Looked {
  readonly revision: Revision;
  readonly by: string;
  /** Null while the review runs. */
  done: { readonly at: number; readonly verdict: string } | null;
}

/** Recent reviews of this host, newest last. They are forgotten with it. */
const reviews = new WeakMap<object, Looked[]>();
const KEPT = 20;

/**
 * Note that `by` is reviewing `revision`. Returns what to say when another review has all of it already or is at it, and
 * how to record how this one ended: with its verdict, or null when it gave none, which then counts for nothing.
 */
export function noteReview(host: object, revision: Revision, by: string) {
  const known = reviews.get(host) ?? [];
  reviews.set(host, known);
  const covers = (other: Revision) =>
    other.root === revision.root && [...revision.files].every(([path, hash]) => other.files.get(path) === hash);
  const prior = known.findLast((looked) => covers(looked.revision));
  const entry: Looked = { revision, by, done: null };
  known.push(entry);
  if (known.length > KEPT) known.shift();
  const note =
    prior === undefined
      ? null
      : prior.done === null
        ? `${prior.by} is reviewing these files, in this same state, right now.`
        : `${prior.by} already reviewed these files, unchanged since, ${Math.max(1, Math.round((Date.now() - prior.done.at) / 60_000))} min ago: ${prior.done.verdict}.`;
  return {
    note,
    ended: (verdict: string | null): void => {
      if (verdict !== null) entry.done = { at: Date.now(), verdict };
      else {
        const at = known.indexOf(entry);
        if (at >= 0) known.splice(at, 1);
      }
    },
  };
}
