import { describe, expect, it } from "vitest";

import { extractCitations, firstLine, keepLineBreaks, renderedPreview } from "./markdown.logic";

/**
 * Text before markdown: the user's line breaks survive, and an answer's web citations are found outside code.
 */

describe("keepLineBreaks", () => {
  it("keeps each typed line on its own line", () => {
    expect(keepLineBreaks("first\nsecond")).toBe("first  \nsecond");
  });

  it("leaves a blank line as a paragraph break", () => {
    expect(keepLineBreaks("one\n\ntwo")).toBe("one\n\ntwo");
  });

  it("does not break before or after a fence", () => {
    const text = "run this\n```sh\nls -l\necho hi\n```\nafter";
    expect(keepLineBreaks(text)).toBe("run this  \n```sh\nls -l\necho hi\n```\nafter");
  });

  it("does not touch lines inside a fence", () => {
    expect(keepLineBreaks("```\na\nb\n```")).toBe("```\na\nb\n```");
  });

  it("keeps a shorter run of the marker from closing a longer fence", () => {
    const text = "````\n```\ninner\n````\nout";
    expect(keepLineBreaks(text)).toBe("````\n```\ninner\n````\nout");
  });

  it("treats a tilde fence as its own marker", () => {
    expect(keepLineBreaks("~~~\na\n~~~\nb\nc")).toBe("~~~\na\n~~~\nb  \nc");
  });

  it("has nothing to say about an empty message", () => {
    expect(keepLineBreaks("")).toBe("");
  });
});

describe("extractCitations", () => {
  it("finds a page once, with its host", () => {
    expect(
      extractCitations("See [the docs](https://www.example.com/docs) and https://example.com/docs again."),
    ).toEqual([{ url: "https://www.example.com/docs", hostname: "example.com" }]);
  });

  it("keeps the order they first appear in", () => {
    const found = extractCitations("https://a.dev/x then https://b.dev/y");
    expect(found.map((citation) => citation.hostname)).toEqual(["a.dev", "b.dev"]);
  });

  it("does not turn a link inside code into a citation", () => {
    expect(extractCitations("```\ncurl https://example.com\n```")).toEqual([]);
    expect(extractCitations("run `curl https://example.com`")).toEqual([]);
  });

  it("takes the sentence's punctuation off the address", () => {
    expect(extractCitations("Read https://example.com/a.")).toEqual([
      { url: "https://example.com/a", hostname: "example.com" },
    ]);
  });

  it("ignores other schemes and bare paths", () => {
    expect(extractCitations("mailto:me@example.com and src/tokenizer.ts:12")).toEqual([]);
  });
});

describe("firstLine and renderedPreview", () => {
  it("takes the first line that has text", () => {
    expect(firstLine("\n\n  hello\nworld")).toBe("hello");
    expect(firstLine("\n \n")).toBe("");
  });

  it("strips the markdown a single line cannot show", () => {
    expect(renderedPreview("## Heading")).toBe("Heading");
    expect(renderedPreview("- **bold** and `code`")).toBe("bold and code");
    expect(renderedPreview("> quoted [link](https://example.com)")).toBe("quoted link");
  });

  it("clips a long first line", () => {
    expect(renderedPreview("y".repeat(200))).toBe(`${"y".repeat(120)}…`);
  });
});
