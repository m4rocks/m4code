import type { FileDiff } from "@/protocol/FileDiff";

/**
 * The diff tab's decisions, without React or the diff renderer: what a `FileDiff` from the host is worth showing,
 * how many lines it touched, and which files are folded away.
 */

export type DiffFileStatus = "added" | "removed" | "renamed" | "modified" | "binary";

export interface DiffFileEntry {
  path: string;
  oldPath: string | null;
  status: DiffFileStatus;
  binary: boolean;
  additions: number;
  deletions: number;
}

export interface DiffTotals {
  additions: number;
  deletions: number;
}

/** Splits text into lines, ignoring the empty tail a trailing newline leaves behind. */
export function textLines(text: string | null): string[] {
  if (text === null || text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Lines added and removed between two versions of a file. The common head and tail are dropped first and the rest
 * counted whole: an exact attribution needs a real diff, and the numbers only label a file in a list. The renderer
 * draws the accurate hunks; this is the summary beside them.
 */
export function lineStats(oldText: string | null, newText: string | null): DiffTotals {
  const before = textLines(oldText);
  const after = textLines(newText);
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  return { additions: after.length - head - tail, deletions: before.length - head - tail };
}

/** The lines a comment is about, cited with where they are, as the message box quotes them. */
export function diffCitation(file: FileDiff, range: { start: number; end: number; side?: "additions" | "deletions" }): string {
  const removed = range.side === "deletions";
  const [from, to] = [Math.min(range.start, range.end), Math.max(range.start, range.end)];
  const lines = textLines(removed ? file.old : file.new).slice(from - 1, to);
  const at = from === to ? `${from}` : `${from}-${to}`;
  return `${(removed ? file.oldPath : null) ?? file.path}:${at}${removed ? " (before the change)" : ""}\n${lines.join("\n")}`;
}

export function diffFileStatus(file: FileDiff): DiffFileStatus {
  // Nothing on either side is nothing to show either: the renderer needs at least one version of the file.
  if (file.binary || (file.old === null && file.new === null)) return "binary";
  if (file.old === null) return "added";
  if (file.new === null) return "removed";
  if (file.oldPath !== null && file.oldPath !== file.path) return "renamed";
  return "modified";
}

export function diffFileEntry(file: FileDiff): DiffFileEntry {
  const status = diffFileStatus(file);
  const stats = status === "binary" ? { additions: 0, deletions: 0 } : lineStats(file.old, file.new);
  return {
    path: file.path,
    oldPath: file.oldPath,
    status,
    binary: status === "binary",
    additions: stats.additions,
    deletions: stats.deletions,
  };
}

export function diffFileEntries(files: readonly FileDiff[]): DiffFileEntry[] {
  return files.map(diffFileEntry);
}

export function diffTotals(entries: readonly DiffFileEntry[]): DiffTotals {
  return entries.reduce<DiffTotals>(
    (total, entry) => ({
      additions: total.additions + entry.additions,
      deletions: total.deletions + entry.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
}

/** The one-letter mark the file list puts before a path, the way git status does. */
export function statusLetter(status: DiffFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "removed":
      return "D";
    case "renamed":
      return "R";
    case "binary":
      return "B";
    case "modified":
      return "M";
  }
}

/** Adds a path to the folded set, or takes it out when it is already folded. */
export function toggleCollapsed(collapsed: readonly string[], path: string): string[] {
  return collapsed.includes(path) ? collapsed.filter((entry) => entry !== path) : [...collapsed, path];
}

/** Unfolds a path and leaves the rest as they were: what a click in the file list means. */
export function expandOnly(collapsed: readonly string[], path: string): string[] {
  return collapsed.includes(path) ? collapsed.filter((entry) => entry !== path) : [...collapsed];
}

/** Nothing to review, said in one line. */
export function emptyDiffMessage(staged: boolean): string {
  return staged ? "Nothing staged." : "No changes in the working tree.";
}
