import { describe, expect, it } from "vite-plus/test";

import {
  attachmentMarker,
  citationBlock,
  fileReference,
  parseReferences,
  referenceFromHref,
  referenceLinks,
  sessionReference,
  symbolReference,
} from "./references.logic";

describe("what inline items send", () => {
  it("names a file, a line and a range the way agents read paths", () => {
    expect(fileReference("src/main.rs", null, null)).toBe("@src/main.rs");
    expect(fileReference("src/main.rs", 12, null)).toBe("@src/main.rs:12");
    expect(fileReference("src/main.rs", 12, 30)).toBe("@src/main.rs:12-30");
  });

  it("names a symbol with where it is defined", () => {
    expect(symbolReference("src/a.rs", 4, "parse")).toBe("`parse` (@src/a.rs:4)");
  });

  it("tells the agent how to open a referenced session", () => {
    expect(sessionReference("t9", "Fix the parser")).toBe(
      'the m4code session "Fix the parser" (id t9; read it with read_code_session)',
    );
  });

  it("marks where an attachment sits", () => {
    expect(attachmentMarker("shot.png", "image/png")).toBe("[image: shot.png]");
    expect(attachmentMarker("notes.txt", "text/plain")).toBe("[file: notes.txt]");
  });

  it("quotes a citation and names its source", () => {
    expect(citationBlock("one\ntwo")).toBe("> one\n> two");
    expect(citationBlock("  ")).toBe("");
  });
});

describe("finding inline items in a sent message", () => {
  it("reads back what each item sends", () => {
    const text = [
      `Look at ${fileReference("src/a.ts", 3, 9)},`,
      symbolReference("src/b.rs", 4, "parse"),
      sessionReference("t9", "Fix the parser"),
      `and ${attachmentMarker("shot.png", "image/png")} ${attachmentMarker("notes.pdf", "application/pdf")}.`,
    ].join(" ");
    expect(parseReferences(text)).toEqual([
      "Look at ",
      { kind: "file", path: "src/a.ts", line: 3, endLine: 9 },
      ", ",
      { kind: "symbol", path: "src/b.rs", line: 4, name: "parse" },
      " ",
      { kind: "session", id: "t9", title: "Fix the parser" },
      " and ",
      { kind: "attachment", name: "shot.png", mime: "image/*", index: null },
      " ",
      { kind: "attachment", name: "notes.pdf", mime: "", index: null },
      ".",
    ]);
  });

  it("numbers an image so the message can name it", () => {
    expect(attachmentMarker("image.png", "image/png", 2)).toBe("[image 2: image.png]");
    expect(parseReferences(`in ${attachmentMarker("image.png", "image/png", 2)}`)).toEqual([
      "in ",
      { kind: "attachment", name: "image.png", mime: "image/*", index: 2 },
    ]);
  });

  it("leaves a sentence's punctuation, an email address and code alone", () => {
    expect(parseReferences("See @README.md.")).toEqual(["See ", { kind: "file", path: "README.md", line: null, endLine: null }, "."]);
    expect(parseReferences("mail me@example.com about `@types/node`")).toEqual(["mail me@example.com about `@types/node`"]);
    expect(parseReferences("```\n@src/a.ts\n```")).toEqual(["```\n@src/a.ts\n```"]);
  });
});

describe("references through the markdown renderer", () => {
  it("carries each reference in a link and reads it back", () => {
    const markdown = referenceLinks(`Fix ${sessionReference("t1", "The (old) parser")} now`);
    const href = /\]\(([^)]*)\)/.exec(markdown)?.[1] ?? "";
    expect(markdown.startsWith("Fix [session](m4ref:")).toBe(true);
    expect(markdown.endsWith(") now")).toBe(true);
    expect(referenceFromHref(href)).toEqual({ kind: "session", id: "t1", title: "The (old) parser" });
    expect(referenceFromHref("https://example.com")).toBeNull();
  });
});
