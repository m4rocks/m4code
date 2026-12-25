/**
 * The change a review is of, what of it fits a prompt, and which reviews have already looked at it. Two reviews are of the
 * same thing when the files hold the same bytes, whatever each compared them with.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { charCount, firstChars } from "../base/text.ts";
import { git } from "../git/exec.ts";
import { capture, parseFilePatches } from "../git/snapshot.ts";

const PRODUCTION_CHARS = 28_000;
const TEST_CHARS = 8_000;
const STAT_CHARS = 2_000;
/** With this much of a budget left, the next file is named rather than started. */
const SCRAP_CHARS = 200;

const DOCUMENTATION = /\.(md|mdx|markdown|rst|adoc|txt)$|(^|\/)(licen[cs]e|changelog|authors|notice)$/i;
/** `.txt` files that build the program. */
const NOT_DOCUMENTATION = /(^|\/)(cmakelists|requirements[^/]*|constraints[^/]*)\.txt$/i;
const TEST = /(^|\/)(tests?|__tests__|spec|e2e)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/i;

export const isDocumentation = (path: string): boolean => DOCUMENTATION.test(path) && !NOT_DOCUMENTATION.test(path);
export const isTest = (path: string): boolean => TEST.test(path);

export interface FilePatch {
  readonly path: string;
  readonly text: string;
}

export interface ReviewChanges {
  readonly stat: string;
  readonly production: string;
  readonly tests: string;
  /** Files the diff below holds part of, or nothing. */
  readonly unseen: readonly string[];
}

/** Lines added and removed, past each hunk's header. */
function changedLines(patch: string): readonly [added: number, removed: number] {
  let [added, removed, inside] = [0, 0, false];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inside = true;
    else if (inside && line.startsWith("+")) added++;
    else if (inside && line.startsWith("-")) removed++;
  }
  return [added, removed];
}

/** The files that fit a shared budget, in their order, the last of them cut at its end. */
function within(files: readonly FilePatch[], budget: number): { readonly text: string; readonly unseen: readonly string[] } {
  let [text, left] = ["", budget];
  const unseen: string[] = [];
  for (const file of files) {
    const size = charCount(file.text);
    if (size <= left) {
      text += file.text;
      left -= size;
    } else if (left > SCRAP_CHARS) {
      text += `${firstChars(file.text, left)}\n[cut here]\n`;
      left = 0;
      unseen.push(`${file.path} (cut)`);
    } else unseen.push(`${file.path} (omitted)`);
  }
  return { text, unseen };
}

/** The facts of a change and as much of it as the budgets hold, whatever its size. */
export function changesOf(wide: readonly FilePatch[], narrow: readonly FilePatch[]): ReviewChanges {
  const lines = wide.map((file) => {
    const [added, removed] = changedLines(file.text);
    return `${file.path} | +${added} -${removed}`;
  });
  const production = within(wide.filter((file) => !isDocumentation(file.path)).filter((file) => !isTest(file.path)), PRODUCTION_CHARS);
  const tests = within(narrow.filter((file) => !isDocumentation(file.path) && isTest(file.path)), TEST_CHARS);
  const stat = lines.join("\n");
  return {
    stat: charCount(stat) > STAT_CHARS ? `${firstChars(stat, STAT_CHARS)}\n[more files not listed]` : stat,
    production: production.text,
    tests: tests.text,
    unseen: [...production.unseen, ...tests.unseen],
  };
}

const fence = (words: string) => `\`\`\`\n${words.trimEnd()}\n\`\`\``;

/** The titled parts that have something in them. */
const sectioned = (sections: readonly (readonly [string, string])[]) =>
  sections.flatMap(([title, words]) => (words === "" ? [] : [`## ${title}\n${words}`])).join("\n\n");

const factsOf = (changes: ReviewChanges): readonly (readonly [string, string])[] => [
  ["Git Diff Stat", changes.stat],
  ["Cut or omitted (read these; do NOT assume they are verified)", changes.unseen.join("\n")],
  ["Current Git Diff", changes.production === "" ? "" : fence(changes.production)],
  ["Test Diff", changes.tests === "" ? "" : fence(changes.tests)],
];

/** What a second opinion on a diff is asked, to answer with a verdict and what it covered. */
export function coveragePrompt(question: string, context: string, changes: ReviewChanges, scope: readonly string[]): string {
  const rules = `Review this diff read-only. Do not modify files, delegate or implement. Read workspace files as needed, and every file listed as cut or omitted. Answer concisely, in this form:
VERDICT: APPROVE or VERDICT: REQUEST_CHANGES
COVERED: the files of the scope you actually reviewed, one "- path" per line, copied as listed. Leave out any you did not.
EVIDENCE: what you checked and why it holds; for changes, the file:line findings.`;
  return `${rules}\n\n${sectioned([["Question", question], ["Context", context], ["Scope", scope.map((path) => `- ${path}`).join("\n")], ...factsOf(changes)])}`;
}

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
