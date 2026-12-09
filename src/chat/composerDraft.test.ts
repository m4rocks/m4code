import { beforeEach, describe, expect, it } from "vitest";

import { clipQuote, quoteBlock, useComposerDraft } from "./composerDraft";

describe("quoteBlock", () => {
  it("marks every line of the message", () => {
    expect(quoteBlock("first\nsecond")).toBe("> first\n> second");
  });

  it("keeps paragraph breaks as empty quotes", () => {
    expect(quoteBlock("one\n\ntwo")).toBe("> one\n>\n> two");
  });

  it("has nothing to quote for empty text", () => {
    expect(quoteBlock("   \n ")).toBe("");
  });

  it("clips a message that would flood the composer", () => {
    const clipped = clipQuote("x".repeat(3000));
    expect(clipped.length).toBeLessThan(2100);
    expect(clipped.endsWith("…")).toBe(true);
  });
});

describe("useComposerDraft", () => {
  beforeEach(() => {
    useComposerDraft.setState({ pending: {} });
  });

  it("keeps what is asked for, in order", () => {
    useComposerDraft.getState().insert("t1", { kind: "citation", text: "one", source: "Claude Code" });
    useComposerDraft.getState().insert("t1", { kind: "text", text: "two" });
    expect(useComposerDraft.getState().pending.t1).toEqual([
      { kind: "citation", text: "one", source: "Claude Code" },
      { kind: "text", text: "two" },
    ]);
  });

  it("gives the items back once", () => {
    useComposerDraft.getState().insert("t1", { kind: "text", text: "hello" });
    expect(useComposerDraft.getState().take("t1")).toEqual([{ kind: "text", text: "hello" }]);
    expect(useComposerDraft.getState().take("t1")).toEqual([]);
  });

  it("keeps sessions apart", () => {
    useComposerDraft.getState().insert("t1", { kind: "text", text: "one" });
    useComposerDraft.getState().insert("t2", { kind: "text", text: "two" });
    expect(useComposerDraft.getState().take("t2")).toEqual([{ kind: "text", text: "two" }]);
    expect(useComposerDraft.getState().pending.t1).toHaveLength(1);
  });

  it("ignores empty insertions", () => {
    useComposerDraft.getState().insert("t1", { kind: "text", text: "  " });
    expect(useComposerDraft.getState().pending.t1).toBeUndefined();
  });
});
