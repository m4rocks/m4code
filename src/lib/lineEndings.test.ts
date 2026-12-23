import { expect, it } from "vite-plus/test";

import { sameEndings } from "./lineEndings";

it("brings the endings of two versions in step, so only the lines that changed differ", () => {
  expect(sameEndings("a\nb\n", "a\r\nB\r\n")).toEqual(["a\nb\n", "a\nB\n"]);
  expect(sameEndings("a\r\nb\r\n", "a\r\nB\n")).toEqual(["a\nb\n", "a\nB\n"]);
});

it("leaves alone a change of nothing but the endings, and a file on one side only", () => {
  expect(sameEndings("a\n", "a\r\n")).toEqual(["a\n", "a\r\n"]);
  expect(sameEndings<string | null>(null, "a\r\n")).toEqual([null, "a\r\n"]);
});
