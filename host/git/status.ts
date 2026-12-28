/** `git.status`: what changed in a checkout, with line counts. */
import { join } from "node:path";

import { Effect } from "effect";

import type { GitFile } from "@/protocol/GitFile";
import type { GitStatus } from "@/protocol/GitStatus";

import type { Failure } from "../base/errors.ts";
import { disk } from "../platform/disk.ts";
import { git, gitMaybe } from "./exec.ts";
import { root } from "./root.ts";

const { lstat, readFile, stat } = disk.promises;

/** Above this, one side of a file is left out of a diff: a client shows the file itself instead. */
export const MAX_TEXT = 1 << 21;

export const status = (cwd: string): Effect.Effect<GitStatus, Failure> =>
  Effect.gen(function* () {
    const tree = yield* root(cwd);
    const [porcelain, numbers] = yield* Effect.all(
      [
        git(tree, ["-c", "core.quotePath=false", "--no-optional-locks", "status", "--porcelain=v1", "-z", "--branch", "-uall"]),
        // A repository without a commit has no HEAD to compare with.
        gitMaybe(tree, ["-c", "core.quotePath=false", "diff", "--numstat", "-z", "HEAD"]),
      ],
      { concurrency: 2 },
    );
    const found = parseStatus(porcelain);
    const counts = numstat(numbers ?? "");
    const files = yield* Effect.forEach(
      found.files,
      (file): Effect.Effect<GitFile> => {
        const count = counts.get(file.path);
        if (count) return Effect.succeed({ ...file, added: count[0], removed: count[1] });
        // A file git has never seen has no diff to count; its own lines are what the turn added.
        if (file.status !== "??") return Effect.succeed(file);
        return Effect.promise(async () => ({ ...file, added: await linesIn(join(tree, file.path)) }));
      },
      { concurrency: 16 },
    );
    return { ...found, files };
  });

/** `git status --porcelain=v1 -z --branch -uall`, as the status a client shows. */
export function parseStatus(porcelain: string): GitStatus {
  const first = porcelain.split("\0", 1)[0] as string;
  const header = first.startsWith("## ") ? parseBranch(first.slice(3)) : { branch: null, upstream: null, ahead: 0, behind: 0 };
  const files = changedFiles(porcelain).map(([status, path]) => ({ path, status, added: 0, removed: 0 }));
  return { ...header, files };
}

/** Each file `git status --porcelain=v1 -z` lists: its two letters, its path, and the file a rename or copy came from. */
export function changedFiles(porcelain: string): [string, string, string | null][] {
  const entries = porcelain.split("\0").filter((entry) => entry !== "" && !entry.startsWith("## "));
  const files: [string, string, string | null][] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as string;
    if (entry.length < 3) continue;
    const code = entry.slice(0, 2);
    // Either letter can say it: the second one does for a file added with `--intent-to-add`.
    const from = /[RC]/.test(code) ? (entries[++i] ?? null) : null;
    files.push([code, entry.slice(3), from]);
  }
  return files;
}

/** The branch header: `main...origin/main [ahead 1, behind 2]`, or `No commits yet on main`, or `HEAD (no branch)`. */
function parseBranch(header: string): Pick<GitStatus, "branch" | "upstream" | "ahead" | "behind"> {
  if (header.startsWith("HEAD (")) return { branch: null, upstream: null, ahead: 0, behind: 0 };
  const bracket = header.indexOf(" [");
  const names = bracket < 0 ? header : header.slice(0, bracket);
  const counts = bracket < 0 ? [] : header.slice(bracket + 2).replace(/\]+$/, "").split(", ");
  const dots = names.indexOf("...");
  const local = dots < 0 ? names : names.slice(0, dots);
  // "No commits yet on main": the branch is what follows the last " on ".
  const branch = (local.split(" on ").at(-1) as string).trim();
  const count = (word: string) => {
    for (const part of counts) {
      const rest = part.startsWith(word) ? part.slice(word.length).trim() : "";
      if (/^\d+$/.test(rest)) return Number(rest);
    }
    return 0;
  };
  const gone = counts.some((part) => part.trim() === "gone");
  const upstream = dots < 0 || gone ? null : names.slice(dots + 3);
  return { branch: branch || null, upstream, ahead: count("ahead "), behind: count("behind ") };
}

/** `git diff --numstat -z`: `added<TAB>removed<TAB>path`, and for a rename an empty path, the old one, the new one. */
export function numstat(text: string): Map<string, [number, number]> {
  const counts = new Map<string, [number, number]>();
  const parts = text.split("\0").filter((part) => part !== "");
  for (let i = 0; i < parts.length; i++) {
    const match = /^([^\t]*)\t([^\t]*)\t(.*)$/s.exec(parts[i] as string);
    if (!match) continue;
    const [, added, removed, listed] = match as unknown as [string, string, string, string];
    let path: string | undefined = listed;
    if (listed === "") path = parts[(i += 2)];
    // A binary file's counts are "-", which reads as nothing.
    const count = (n: string) => (/^\d+$/.test(n) ? Number(n) : 0);
    if (path !== undefined) counts.set(path, [count(added), count(removed)]);
  }
  return counts;
}

/** How many lines a file git has never seen holds; 0 when it cannot be read as text. */
async function linesIn(path: string): Promise<number> {
  try {
    // The size first: this runs over every new file for a status, and one may be a database or a video.
    const meta = await stat(path);
    if (!meta.isFile() || meta.size > MAX_TEXT) return 0;
    const bytes = await readFile(path);
    if (bytes.length > MAX_TEXT || bytes.includes(0)) return 0;
    let newlines = 0;
    for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) newlines++;
    return newlines + (bytes.length > 0 && bytes.at(-1) !== 10 ? 1 : 0);
  } catch {
    return 0;
  }
}

export const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);
