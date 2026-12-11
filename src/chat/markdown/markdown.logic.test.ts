import { describe, expect, it } from "vite-plus/test";

import { extractCitations, firstLine, keepLineBreaks, markdownBlocks, renderedPreview } from "./markdown.logic";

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

describe("markdownBlocks", () => {
  const joined = (text: string) => markdownBlocks(text).join("\n");

  it("splits paragraphs and headings at blank lines and gives the text back", () => {
    const text = "## Title\n\nFirst paragraph\nstill first.\n\nSecond.";
    expect(markdownBlocks(text)).toEqual(["## Title\n", "First paragraph\nstill first.\n", "Second."]);
    expect(joined(text)).toBe(text);
  });

  it("keeps a fence whole, blank lines and all", () => {
    const text = "Before\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter";
    expect(markdownBlocks(text)).toEqual(["Before\n", "```ts\nconst a = 1;\n\nconst b = 2;\n```\n", "After"]);
  });

  it("keeps an unclosed fence open to the end while it streams", () => {
    const text = "Intro\n\n```\ncode\n\nmore";
    expect(markdownBlocks(text)).toEqual(["Intro\n", "```\ncode\n\nmore"]);
  });

  it("keeps a loose list and its indented paragraphs together", () => {
    const text = "- one\n\n- two\n\n  more about two\n\n1. first\n\n2. second\n\nAfter the list.";
    expect(markdownBlocks(text)).toEqual(["- one\n\n- two\n\n  more about two\n\n1. first\n\n2. second\n", "After the list."]);
  });

  it("leaves a message with references or footnotes whole", () => {
    const text = "See [the docs][d].\n\nMore.\n\n[d]: https://example.com";
    expect(markdownBlocks(text)).toEqual([text]);
    const notes = "A claim.[^1]\n\nMore.\n\n[^1]: The source.";
    expect(markdownBlocks(notes)).toEqual([notes]);
  });

  it("treats a longer closing fence as closing and a shorter one as content", () => {
    const text = "````\n```\n\n````\n\nAfter";
    expect(markdownBlocks(text)).toEqual(["````\n```\n\n````\n", "After"]);
  });
});
