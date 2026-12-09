import { describe, expect, it } from "vitest";

import { attachmentMarker, citationBlock, fileReference, sessionReference, symbolReference } from "./references.logic";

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
    expect(citationBlock("one\ntwo", "Claude Code")).toBe("> one\n> two\n>\n> — Claude Code");
    expect(citationBlock("  ", "Claude Code")).toBe("");
  });
});
