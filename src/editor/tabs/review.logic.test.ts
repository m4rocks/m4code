import { parseDiffFromFile } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import type { FileDiff } from "@/protocol/FileDiff";

import { committedPaths, redo, undoFile, undoHunk, type PutFile } from "./review.logic";

const file = (over: Partial<FileDiff>): FileDiff => ({ path: "a.ts", oldPath: null, old: "", new: "", binary: false, ...over });
const numbered = (count: number, change: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, at) => change[at + 1] ?? `line ${at + 1}\n`).join("");

/** Runs steps over a folder the way the host does, refusing one that finds something else. */
function run(folder: Record<string, string>, steps: PutFile[]): Record<string, string> {
  const next = { ...folder };
  for (const step of steps) {
    expect(next[step.path] ?? null).toBe(step.expected);
    if (step.text === null) delete next[step.path];
    else next[step.path] = step.text;
  }
  return next;
}

describe("undoing a file", () => {
  it.each([
    ["changed", file({ old: "one\n", new: "two\n" }), { "a.ts": "two\n" }, { "a.ts": "one\n" }],
    ["added", file({ old: null, new: "two\n" }), { "a.ts": "two\n" }, {}],
    ["removed", file({ old: "one\n", new: null }), {}, { "a.ts": "one\n" }],
    ["renamed", file({ oldPath: "b.ts", old: "one\n", new: "two\n" }), { "a.ts": "two\n" }, { "b.ts": "one\n" }],
  ])("puts a %s file back, and takes that back", (_, change, after, before) => {
    const steps = undoFile(change);
    expect(run(after, steps)).toEqual(before);
    expect(run(before, redo(steps))).toEqual(after);
  });
});

describe("undoing one change", () => {
  it("leaves the file's other changes and its last line's missing ending", () => {
    const old = numbered(40) + "end";
    const next = numbered(40, { 3: "THREE\nand more\n", 30: "" }) + "end!";
    const change = file({ old, new: next });
    const { hunks } = parseDiffFromFile({ name: "a.ts", contents: old }, { name: "a.ts", contents: next });
    expect(hunks).toHaveLength(3);
    const undone = hunks.map((hunk) => undoHunk(change, hunk)[0]!.text);
    expect(undone).toEqual([
      numbered(40, { 30: "" }) + "end!",
      numbered(40, { 3: "THREE\nand more\n" }) + "end!",
      numbered(40, { 3: "THREE\nand more\n", 30: "" }) + "end",
    ]);
  });

  it("has nothing to do for a file only one side has", () => {
    expect(undoHunk(file({ old: null, new: "a\n" }), { additionLineIndex: 0, additionCount: 1, deletionLineIndex: 0, deletionCount: 0 })).toEqual([]);
  });
});

it("commits both names of a renamed file", () => {
  expect(committedPaths([{ path: "a", oldPath: null }, { path: "b", oldPath: "old" }, { path: "c", oldPath: "c" }])).toEqual(["a", "old", "b", "c"]);
});
