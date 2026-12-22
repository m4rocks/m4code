import { expect, it } from "vite-plus/test";

import { reviewMessage, useReviewComments, type ReviewComment } from "./comments.logic";

const comment = (path: string, line: number, text: string): ReviewComment => ({ id: text, path, side: "additions", line, quote: `${path}:${line}\ncode`, text });

it("sends the comments in reading order, each under its lines", () => {
  const message = reviewMessage([comment("b.ts", 2, "second file "), comment("a.ts", 9, "later"), comment("a.ts", 3, "earlier")], ["a.ts", "b.ts"]);
  expect(message).toBe("> a.ts:3\n> code\n\nearlier\n\n> a.ts:9\n> code\n\nlater\n\n> b.ts:2\n> code\n\nsecond file");
});

it("keeps each session's comments to itself", () => {
  const { add, remove, clear } = useReviewComments.getState();
  add("one", comment("a.ts", 1, "x"));
  add("one", comment("a.ts", 2, "y"));
  add("two", comment("a.ts", 1, "z"));
  remove("one", useReviewComments.getState().byThread.one![0]!.id);
  expect(useReviewComments.getState().byThread.one!.map((c) => c.text)).toEqual(["y"]);
  clear("one");
  expect(useReviewComments.getState().byThread.two).toHaveLength(1);
});
