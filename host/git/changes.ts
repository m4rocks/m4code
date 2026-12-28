/** `git.commit`, `git.push`, `git.pull`, `git.putFile`, `git.switch` and the worktree a new session is given. */
import { dirname, join } from "node:path";

import { Effect } from "effect";

import type { FileDiff } from "@/protocol/FileDiff";

import { type Failure, failure, messageOf, refuse, type RpcError } from "../base/errors.ts";
import { type Access, guarded } from "../files/access.ts";
import { createWith, readFileText, writeAtomic } from "../files/entries.ts";
import { disk } from "../platform/disk.ts";
import { checkBranchName, createBranch, switchBranch } from "./commit.ts";
import { git, gitMaybe, gitSucceeds } from "./exec.ts";
import { detect } from "./info.ts";
import { limited } from "./limit.ts";
import { relatives } from "./paths.ts";
import { checkReview, checkReviewPaths } from "./review.ts";
import { currentBranch, root } from "./root.ts";
import { allCrlf, lf, sameText } from "./sides.ts";
import { changedFiles } from "./status.ts";
import { withoutAgentCredits } from "./message.ts";
import { folder, source } from "./worktree.ts";

const { existsSync, lstatSync } = disk;
const { mkdir, rm } = disk.promises;

const failed = (error: Failure) => refuse("failed", error.message);

/** `paths`, and the file each one that is a rename came from. */
const withRenameSources = (tree: string, paths: readonly string[]): Effect.Effect<readonly string[], Failure> =>
  Effect.map(git(tree, ["-c", "core.quotePath=false", "--no-optional-locks", "status", "--porcelain=v1", "-z", "-uno"]), (porcelain) => {
    const all = [...paths];
    for (const [code, path, from] of changedFiles(porcelain)) {
      if (from !== null && code.includes("R") && !all.includes(from) && paths.includes(path)) all.push(from);
    }
    return all;
  });

/** Commit everything that changed, or only `paths`, leaving whatever else was staged as it was. */
export const commitChanges = (
  tree: string,
  message: string,
  push: boolean,
  chosen: readonly string[] | null,
  reviewed: boolean,
): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    // Staging now would commit the conflict markers.
    if ((yield* git(tree, ["diff", "--name-only", "--diff-filter=U"])).trim() !== "") {
      return yield* failure("Resolve the merge conflicts first.");
    }
    // A status shows a rename under its new name alone, and committing only that would leave the old file's deletion. A
    // review names both, and commits exactly what it showed.
    const paths = chosen !== null && !reviewed ? yield* withRenameSources(tree, chosen) : chosen;
    const run = (args: readonly string[], input?: string) =>
      git(tree, limited(args, paths), input === undefined ? {} : { input });
    let staged = false;
    if (paths === null || paths.length > 0) {
      if (paths === null) {
        yield* run(["add", "-A"]);
      } else {
        // Staged deletions (including the old name of a staged rename) no longer match git add. They still belong in
        // the pathspec passed to git commit.
        const listed = yield* run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
        const stageable = listed.split("\0").filter((path) => path !== "");
        const known = new Set(stageable);
        // A folder, or a repository inside this one, is listed by what it holds or with a slash at its end.
        const toAdd = paths.filter((path) => known.has(path) || stageable.some((other) => other.startsWith(`${path}/`)));
        if (toAdd.length > 0) yield* git(tree, limited(["add", "-A"], toAdd));
      }
      staged = (yield* run(["diff", "--cached", "--name-only"])).trim() !== "";
    }
    if (staged) yield* run(["commit", "-F", "-"], message);
    const subject = (message.split("\n")[0] as string).replace(/\r$/, "");
    if (push) yield* pushBranch(tree);
    if (staged) return push ? `Committed and pushed: ${subject}` : `Committed: ${subject}`;
    return push ? "Nothing to commit; pushed" : "Nothing to commit";
  });

export interface CommitRequest {
  readonly message: string;
  /** Only these files, relative to the checkout; everything that changed without it. */
  readonly paths: readonly string[] | null;
  readonly reviewed: readonly FileDiff[] | null;
}

/** The checks of `git.commit` that come before the folder is looked at. `stripCredits` is the user's
 * `disableAgentAttribution` setting. */
export const prepareCommit = (request: CommitRequest, stripCredits: boolean): Effect.Effect<CommitRequest, RpcError> =>
  Effect.gen(function* () {
    const { reviewed } = request;
    let paths = request.paths;
    if (reviewed !== null) yield* checkReviewPaths(paths, reviewed);
    else paths = yield* relatives(paths);
    const message = (stripCredits ? withoutAgentCredits(request.message) : request.message).trim();
    if (message === "") return yield* refuse("bad_request", "Write a commit message first.");
    return { message, paths, reviewed };
  });

/** `git.commit`, with what `prepareCommit` answered. */
export const commit = (cwd: string, request: CommitRequest, push: boolean): Effect.Effect<string, RpcError> =>
  Effect.gen(function* () {
    const tree = yield* root(cwd).pipe(Effect.mapError(failed));
    if (request.reviewed !== null) yield* checkReview(tree, request.reviewed);
    return yield* commitChanges(tree, request.message, push, request.paths, request.reviewed !== null).pipe(Effect.mapError(failed));
  });

const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

const ioFailed = <A>(what: string, work: () => Promise<A>): Effect.Effect<A, RpcError> =>
  Effect.tryPromise({ try: work, catch: (error) => refuse("failed", `${what}: ${messageOf(error)}`) });

/**
 * `git.putFile`: puts one file of the checkout at `tree` in a state a diff showed it in, which is how a review undoes a
 * change and takes the undo back. Null on either side is no file there. `path` is one `relative` accepted.
 */
export const putFile = (
  access: Access,
  tree: string,
  relativePath: string,
  expected: string | null,
  text: string | null,
): Effect.Effect<void, RpcError> =>
  Effect.gen(function* () {
    const path = join(tree, relativePath);
    if (isLink(path)) return yield* refuse("bad_request", "Symbolic links cannot be reverted from a text diff.");
    // Resolve parent directories before checking what the host may touch.
    const check = guarded(access, path);
    const resolved = yield* check.pipe(Effect.orElseSucceed(() => null));
    const now = resolved !== null && lstatSync(resolved, { throwIfNoEntry: false })?.isFile() ? yield* readFileText(resolved) : null;
    if (!sameText(now, expected) || (expected === null && existsSync(path))) {
      return yield* refuse("conflict", "This file has changed since the review was made. Reload it first.");
    }
    // A diff can show the file as git stores it, with LF, while the working tree has CRLF: it keeps the endings it
    // has, unless the endings are the change itself.
    const crlf = now !== null && allCrlf(now) && !sameText(expected, text);
    if (text !== null) {
      const written = crlf ? lf(text).replaceAll("\n", "\r\n") : text;
      const parent = dirname(path);
      if (!existsSync(parent)) {
        // Its folder went with the file; the nearest one still there must be ours to write in.
        let standing = parent;
        while (!existsSync(standing) && dirname(standing) !== standing) standing = dirname(standing);
        yield* guarded(access, standing);
        yield* ioFailed("Could not make the folder", () => mkdir(parent, { recursive: true }));
      }
      yield* guarded(access, path);
      // Replace the named entry, even if it became a link after the check.
      yield* expected === null ? createWith(path, written) : writeAtomic(path, written);
    } else if (expected !== null) {
      yield* check;
      yield* ioFailed("Could not remove the file", () => rm(path));
    }
  });

/** Push the current branch, starting to track origin's when it does not yet. */
export const pushBranch = (tree: string): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const branch = yield* currentBranch(tree);
    if (yield* gitSucceeds(tree, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])) {
      yield* git(tree, ["push"]);
      return `Pushed ${branch}`;
    }
    yield* git(tree, ["push", "-u", "origin", "HEAD"]);
    return `Pushed ${branch} to origin`;
  });

/** Fast-forward only: a pull never makes a merge commit the user did not ask for. */
export const pullBranch = (tree: string): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const branch = yield* currentBranch(tree);
    const before = yield* gitMaybe(tree, ["rev-parse", "HEAD"]);
    yield* git(tree, ["pull", "--ff-only"]);
    const now = yield* gitMaybe(tree, ["rev-parse", "HEAD"]);
    return before === now ? `${branch} is up to date` : `Pulled ${branch}`;
  });

export const push = (cwd: string): Effect.Effect<string, Failure> => Effect.flatMap(root(cwd), pushBranch);

export const pull = (cwd: string): Effect.Effect<string, Failure> => Effect.flatMap(root(cwd), pullBranch);

/** The branch name of `git.switch`, checked before the folder is: a name git would read as an option is a bad request,
 * not a git failure. */
export const checkSwitchName = (raw: string): Effect.Effect<string, RpcError> => {
  const branch = raw.trim();
  if (branch === "") return Effect.fail(refuse("bad_request", "Name a branch."));
  const why = checkBranchName(branch);
  return why === null ? Effect.succeed(branch) : Effect.fail(refuse("bad_request", why));
};

export const switchTo = (cwd: string, branch: string, create: boolean): Effect.Effect<string, Failure> =>
  Effect.flatMap(root(cwd), (tree) => (create ? createBranch(tree, branch) : switchBranch(tree, branch)));

/** A branch and a folder name for a session, out of its id. A UUIDv7 starts with its timestamp, so the head alone
 * repeats for sessions made close together; the random tail keeps each session's worktree its own. */
export function shortId(threadId: string): string {
  const chars = threadId.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (chars === "") return "session";
  return chars.length <= 16 ? chars : `${chars.slice(0, 8)}-${chars.slice(-8)}`;
}

/** A worktree for a session, on a branch of its own, in the data folder's worktree store. */
export const createSessionWorktree = (store: string, main: string, threadId: string): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const short = shortId(threadId);
    const info = yield* detect(main);
    if (info === null) return yield* failure(`${main} is not in a git repository, so it cannot have a worktree.`);
    const checkout = yield* source(info).pipe(
      Effect.mapError((why) => failure(`A worktree can't be made: the folder ${why.message}.`)),
    );
    // What HEAD says is not always enough to tell a repository without commits; git answers for certain.
    if (!(yield* gitSucceeds(checkout, ["rev-parse", "--verify", "-q", "HEAD"]))) {
      return yield* failure("A worktree can't be made: the folder has no commits yet.");
    }
    const tree = folder(store, checkout, `m4code-${short}`);
    // A retried call finds the worktree it made the first time.
    if (existsSync(tree)) return tree;
    // From what the user has checked out: a session starts where they are, without a fetch in their way.
    yield* git(checkout, ["worktree", "add", "--no-track", "-b", `m4code/${short}`, "--", tree, "HEAD"]);
    return tree;
  });
