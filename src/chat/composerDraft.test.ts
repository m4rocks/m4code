import { beforeEach, describe, expect, it } from "vitest";

import { quoteBlock, useComposerDraft } from "./composerDraft";

describe("quoteBlock", () => {
  it("marks every line of the message", () => {
    expect(quoteBlock("first\nsecond")).toBe("> first\n> second\n\n");
  });

  it("keeps paragraph breaks as empty quotes", () => {
    expect(quoteBlock("one\n\ntwo")).toBe("> one\n>\n> two\n\n");
  });

  it("has nothing to quote for empty text", () => {
    expect(quoteBlock("   \n ")).toBe("");
  });

  it("clips a message that would flood the composer", () => {
    const quoted = quoteBlock("x".repeat(3000));
    expect(quoted.length).toBeLessThan(2100);
    expect(quoted.endsWith("…\n\n")).toBe(true);
  });
});

describe("useComposerDraft", () => {
  beforeEach(() => {
    useComposerDraft.setState({ pending: {} });
  });

  it("appends what a second quote adds", () => {
    useComposerDraft.getState().insert("t1", quoteBlock("one"));
    useComposerDraft.getState().insert("t1", quoteBlock("two"));
    expect(useComposerDraft.getState().pending.t1).toBe("> one\n\n> two\n\n");
  });

  it("gives the text back once", () => {
    useComposerDraft.getState().insert("t1", "hello");
    expect(useComposerDraft.getState().take("t1")).toBe("hello");
    expect(useComposerDraft.getState().take("t1")).toBeNull();
  });

  it("keeps sessions apart", () => {
    useComposerDraft.getState().insert("t1", "one");
    useComposerDraft.getState().insert("t2", "two");
    expect(useComposerDraft.getState().take("t2")).toBe("two");
    expect(useComposerDraft.getState().pending.t1).toBe("one");
  });

  it("ignores empty insertions", () => {
    useComposerDraft.getState().insert("t1", "");
    expect(useComposerDraft.getState().pending.t1).toBeUndefined();
  });
});
