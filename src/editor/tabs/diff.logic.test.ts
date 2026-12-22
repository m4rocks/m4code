import { expect, it } from "vite-plus/test";

import type { FileDiff } from "@/protocol/FileDiff";

import { lineStats, diffCitation } from "./diff.logic";

const file: FileDiff = { path: "src/new.ts", oldPath: "src/old.ts", old: "a\nb\nc\n", new: "a\nB\nC\nd\n", binary: false };

it("cites the lines of the side that was pointed at, from the file that side is", () => {
  expect(diffCitation(file, { start: 2, end: 2, side: "additions" })).toBe("src/new.ts:2\nB");
  expect(diffCitation(file, { start: 3, end: 2, side: "additions" })).toBe("src/new.ts:2-3\nB\nC");
  expect(diffCitation(file, { start: 2, end: 2, side: "deletions" })).toBe("src/old.ts:2 (before the change)\nb");
});

it("counts only the lines that changed, however far apart they are", () => {
  const lines = Array.from({ length: 100 }, (_, at) => `line ${at}`);
  const changed = ["first", ...lines.slice(0, 50), "middle", ...lines.slice(51, 99), "last"];
  const text = (list: string[]) => list.join("\n") + "\n";
  expect(lineStats(text(lines), text(changed))).toEqual({ additions: 3, deletions: 2 });
  expect(lineStats(text(changed), text(lines))).toEqual({ additions: 2, deletions: 3 });
  expect(lineStats("a\nb\nc\n", "c\na\nb\n")).toEqual({ additions: 1, deletions: 1 });
  expect(lineStats(null, "a\nb\n")).toEqual({ additions: 2, deletions: 0 });
  expect(lineStats("a\nb\n", "a\nb\n")).toEqual({ additions: 0, deletions: 0 });
  // Too much to count exactly: the changed middle, whole.
  const long = (word: string) => Array.from({ length: 5000 }, (_, at) => `${word} ${at}`).join("\n");
  expect(lineStats(long("old"), long("new"))).toEqual({ additions: 5000, deletions: 5000 });
});
