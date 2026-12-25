import { describe, expect, it } from "vite-plus/test";

import { byBytes, byPath } from "./order.ts";

describe("order", () => {
  it("sorts strings by code point, as Rust does", () => {
    expect(["😀", "\uffff", "b", "a", "ab", "B"].sort(byBytes)).toEqual(["B", "a", "ab", "b", "\uffff", "😀"]);
  });

  it("sorts paths folder by folder", () => {
    expect(["a-b/c", "a/b", "a"].sort(byPath)).toEqual(["a", "a/b", "a-b/c"]);
  });
});
