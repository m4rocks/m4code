import { describe, expect, it } from "vite-plus/test";

import type { FileDiff } from "@/protocol/FileDiff";

import {
  diffFileEntries,
  diffFileEntry,
  diffFileStatus,
  diffTotals,
  emptyDiffMessage,
  expandOnly,
  lineStats,
  statusLetter,
  textLines,
  toggleCollapsed,
} from "./diff.logic";

function file(overrides: Partial<FileDiff>): FileDiff {
  return { path: "src/a.ts", oldPath: null, old: "", new: "", binary: false, ...overrides };
}

describe("lineStats", () => {
  it("counts nothing for an unchanged file", () => {
    expect(lineStats("a\nb\n", "a\nb\n")).toEqual({ additions: 0, deletions: 0 });
    expect(lineStats(null, null)).toEqual({ additions: 0, deletions: 0 });
  });

  it("counts an append and a deletion", () => {
    expect(lineStats("a\n", "a\nb\n")).toEqual({ additions: 1, deletions: 0 });
    expect(lineStats("a\nb\n", "a\n")).toEqual({ additions: 0, deletions: 1 });
  });

  it("counts a replaced line as one of each", () => {
    expect(lineStats("a\nb\nc\n", "a\nB\nc\n")).toEqual({ additions: 1, deletions: 1 });
  });

  it("counts a new or deleted file whole", () => {
    expect(lineStats(null, "a\nb\nc\n")).toEqual({ additions: 3, deletions: 0 });
    expect(lineStats("a\nb\n", null)).toEqual({ additions: 0, deletions: 2 });
  });

  it("does not count the trailing newline as a line", () => {
    expect(textLines("a\nb\n")).toEqual(["a", "b"]);
    expect(textLines("a\nb")).toEqual(["a", "b"]);
    expect(textLines("")).toEqual([]);
    expect(textLines(null)).toEqual([]);
  });
});

describe("diffFileStatus", () => {
  it("names what happened to a file", () => {
    expect(diffFileStatus(file({ old: null }))).toBe("added");
    expect(diffFileStatus(file({ new: null }))).toBe("removed");
    expect(diffFileStatus(file({ oldPath: "src/old.ts" }))).toBe("renamed");
    expect(diffFileStatus(file({}))).toBe("modified");
    expect(diffFileStatus(file({ binary: true }))).toBe("binary");
  });

  it("marks each status with one letter", () => {
    expect(statusLetter("added")).toBe("A");
    expect(statusLetter("removed")).toBe("D");
    expect(statusLetter("renamed")).toBe("R");
    expect(statusLetter("modified")).toBe("M");
    expect(statusLetter("binary")).toBe("B");
  });
});

describe("diffFileEntry", () => {
  it("carries the path, status and counts", () => {
    const entry = diffFileEntry(
      file({ path: "src/b.ts", oldPath: "src/a.ts", old: "one\n", new: "one\ntwo\n" }),
    );
    expect(entry).toEqual({
      path: "src/b.ts",
      oldPath: "src/a.ts",
      status: "renamed",
      binary: false,
      additions: 1,
      deletions: 0,
    });
  });

  it("counts nothing for a binary file", () => {
    const entry = diffFileEntry(file({ binary: true, old: "a\n", new: "b\n" }));
    expect(entry.additions).toBe(0);
    expect(entry.deletions).toBe(0);
    expect(entry.binary).toBe(true);
  });

  it("totals a review", () => {
    const entries = diffFileEntries([
      file({ path: "a.ts", old: "x\n", new: "x\ny\n" }),
      file({ path: "b.ts", old: "one\ntwo\n", new: "one\n" }),
      file({ path: "c.png", binary: true }),
    ]);
    expect(diffTotals(entries)).toEqual({ additions: 1, deletions: 1 });
  });
});

describe("collapse", () => {
  it("folds and unfolds one file at a time", () => {
    expect(toggleCollapsed([], "a.ts")).toEqual(["a.ts"]);
    expect(toggleCollapsed(["a.ts", "b.ts"], "a.ts")).toEqual(["b.ts"]);
  });

  it("unfolds for a click in the file list without folding anything else", () => {
    expect(expandOnly(["a.ts"], "a.ts")).toEqual([]);
    expect(expandOnly(["a.ts"], "b.ts")).toEqual(["a.ts"]);
  });
});

describe("emptyDiffMessage", () => {
  it("knows which side is empty", () => {
    expect(emptyDiffMessage(false)).toBe("No changes in the working tree.");
    expect(emptyDiffMessage(true)).toBe("Nothing staged.");
  });
});
