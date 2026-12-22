import type { Hunk } from "@pierre/diffs";

import type { FileDiff } from "@/protocol/FileDiff";

/** One file taken from what it holds to what it should hold; `null` is no file there. */
export interface PutFile {
  path: string;
  expected: string | null;
  text: string | null;
}

/** What puts a changed file back as it was, old name first, so a failure half way loses nothing. */
export function undoFile(file: FileDiff): PutFile[] {
  if (file.oldPath !== null && file.oldPath !== file.path)
    return [
      { path: file.oldPath, expected: null, text: file.old },
      { path: file.path, expected: file.new, text: null },
    ];
  return [{ path: file.path, expected: file.new, text: file.old }];
}

/** What takes the undo back: the same steps from the other end. */
export function redo(steps: readonly PutFile[]): PutFile[] {
  return [...steps].reverse().map((step) => ({ path: step.path, expected: step.text, text: step.expected }));
}

/** Lines with their endings, so the text joins back to exactly what it was. */
function rawLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

type Span = Pick<Hunk, "additionLineIndex" | "additionCount" | "deletionLineIndex" | "deletionCount">;

/** What puts one run of changed lines back and leaves the file's other changes; none for a file only one side has. */
export function undoHunk(file: FileDiff, hunk: Span): PutFile[] {
  if (file.old === null || file.new === null) return [];
  const [before, after] = [rawLines(file.old), rawLines(file.new)];
  const text = [
    ...after.slice(0, hunk.additionLineIndex),
    ...before.slice(hunk.deletionLineIndex, hunk.deletionLineIndex + hunk.deletionCount),
    ...after.slice(hunk.additionLineIndex + hunk.additionCount),
  ].join("");
  return [{ path: file.path, expected: file.new, text }];
}

/** A file's own path, and the one it was renamed from: a commit of the rename has to take both. */
export function committedPaths(files: readonly { path: string; oldPath: string | null }[]): string[] {
  return files.flatMap((file) => (file.oldPath !== null && file.oldPath !== file.path ? [file.oldPath, file.path] : [file.path]));
}
