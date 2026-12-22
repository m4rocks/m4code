import { expect, it } from "vite-plus/test";

import type { FileDiff } from "@/protocol/FileDiff";

import { diffCitation } from "./diff.logic";

const file: FileDiff = { path: "src/new.ts", oldPath: "src/old.ts", old: "a\nb\nc\n", new: "a\nB\nC\nd\n", binary: false };

it("cites the lines of the side that was pointed at, from the file that side is", () => {
  expect(diffCitation(file, { start: 2, end: 2, side: "additions" })).toBe("src/new.ts:2\nB");
  expect(diffCitation(file, { start: 3, end: 2, side: "additions" })).toBe("src/new.ts:2-3\nB\nC");
  expect(diffCitation(file, { start: 2, end: 2, side: "deletions" })).toBe("src/old.ts:2 (before the change)\nb");
});
