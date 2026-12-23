import { expect, it } from "vite-plus/test";

import { at, count } from "./json.ts";
import { charCount, firstBytes, firstChars, lastBytes } from "./text.ts";
import { v7 } from "./uuid.ts";

it("cuts text to bytes without cutting a character", () => {
  expect([firstBytes("héllo", 2), firstBytes("héllo", 3), lastBytes("hellé", 1), lastBytes("hellé", 2)]).toEqual(["h", "hé", "", "é"]);
  expect([firstBytes("a😀b", 4), lastBytes("a😀b", 4), firstBytes("abc", 9)]).toEqual(["a", "b", "abc"]);
});

it("counts an emoji as one character", () => {
  expect([firstChars("😀😀a", 2), firstChars("ab", 5), charCount("😀a")]).toEqual(["😀😀", "ab", 2]);
});

it("makes sortable version 7 ids, also within one millisecond", () => {
  const ids = Array.from({ length: 10_000 }, () => v7(1_700_000_000_000));
  expect(ids).toEqual([...ids].sort());
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids[0]).toMatch(/^018bcfe5-6800-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

it("reads only what is really there", () => {
  expect([at({ a: [{ b: 1 }] }, "a", 0, "b"), at({}, "constructor"), at(null, "a"), at("text", "length")]).toEqual([1, undefined, undefined, undefined]);
  expect([count(3), count(-1), count(1.5), count("3")]).toEqual([3, null, null, null]);
});
