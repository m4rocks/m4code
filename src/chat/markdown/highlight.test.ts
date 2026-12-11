import { describe, expect, it } from "vite-plus/test";

import { highlightCode } from "./highlight";

describe("highlightCode", () => {
  it("highlights a known language into coloured spans", async () => {
    const html = await highlightCode("const answer: number = 42;", "typescript", "dark");
    expect(html.startsWith("<pre")).toBe(true);
    expect(html).toContain("answer");
    expect(html).toContain("github-dark");
  });

  it("uses the light theme for the light window", async () => {
    expect(await highlightCode("const a = 1;", "ts", "light")).toContain("github-light");
  });

  it("falls back to plain text for an unknown language", async () => {
    const html = await highlightCode("not a language", "klingon", "dark");
    expect(html).toContain("not a language");
  });

  it("serves a repeated block from the cache", async () => {
    const first = await highlightCode("let x = 1;", "javascript", "dark");
    const second = await highlightCode("let x = 1;", "javascript", "dark");
    expect(second).toBe(first);
  });
});
