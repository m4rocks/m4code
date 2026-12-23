import { describe, expect, it } from "vite-plus/test";

import { markdownBlocks } from "./markdown.logic";

import type { Entry } from "@/protocol/Entry";

import { extractSuggestions, stripSuggestionsFences, suggestionsFromEntries } from "./suggestions.logic";

describe("suggestions.logic", () => {
  it("extracts JSON suggestions, normalises aliases, deduplicates, and caps at four", () => {
    const md = [
      "Done.",
      "",
      "```suggestions",
      JSON.stringify([
        { label: "Commit & push", text: "Commit and push these changes." },
        { label: "Commit & push", text: "Commit and push these changes." },
        { label: "Run tests", prompt: "Run the full test suite." },
        "Explain the diff",
        { title: "Open PR", message: "Open a pull request." },
        { label: "Fifth ignored", text: "Should be capped." },
      ]),
      "```",
    ].join("\n");

    expect(extractSuggestions(md)).toEqual([
      { label: "Commit & push", text: "Commit and push these changes." },
      { label: "Run tests", text: "Run the full test suite." },
      { label: "Explain the diff", text: "Explain the diff" },
      { label: "Open PR", text: "Open a pull request." },
    ]);
  });

  it("keeps a known action and ignores an unknown one", () => {
    const md =
      '```suggestions\n[{"label":"Fresh","text":"Continue.","action":"fresh"},{"label":"Odd","text":"Do it.","action":"explode"},{"label":"Fresh","text":"Continue."}]\n```';
    expect(extractSuggestions(md)).toEqual([
      { label: "Fresh", text: "Continue.", action: "fresh" },
      { label: "Odd", text: "Do it." },
      { label: "Fresh", text: "Continue." },
    ]);
  });

  it("accepts wrapped objects and pipe-delimited line fallbacks", () => {
    expect(
      extractSuggestions('```follow-ups\n{"suggestions":[{"label":"Retry","text":"Retry the build."}]}\n```'),
    ).toEqual([{ label: "Retry", text: "Retry the build." }]);

    expect(
      extractSuggestions("```suggestions\n- Fix lint | Fix the lint warnings.\n- Show diff\n```"),
    ).toEqual([
      { label: "Fix lint", text: "Fix the lint warnings." },
      { label: "Show diff", text: "Show diff" },
    ]);
  });

  it("ignores suggestions fences nested inside outer code examples", () => {
    const md = [
      "Example:",
      "",
      "````markdown",
      "```suggestions",
      '[{"label":"Not real","text":"Do not extract."}]',
      "```",
      "````",
    ].join("\n");

    expect(extractSuggestions(md)).toEqual([]);
    expect(stripSuggestionsFences(md)).toBe(md);
  });

  it("strips both closed and still-streaming open suggestions fences cleanly", () => {
    const closed = 'All green.\n\n```suggestions\n[{"label":"Push","text":"Push to main."}]\n```\n';
    expect(stripSuggestionsFences(closed)).toBe("All green.");

    const streaming = 'All green.\n\n```suggestions\n[{"label":"Pu';
    expect(stripSuggestionsFences(streaming)).toBe("All green.");
  });

  it("reads active suggestions from the latest assistant turn and clears after a user message", () => {
    const withSuggestions: Entry[] = [
      { User: "Check status" },
      { Agent: 'Everything passed.\n\n```suggestions\n[{"label":"Commit","text":"Commit these changes."}]\n```' },
    ];
    expect(suggestionsFromEntries(withSuggestions)).toEqual([
      { label: "Commit", text: "Commit these changes." },
    ]);

    const afterUserReply: Entry[] = [...withSuggestions, { User: "Thanks, now do something else" }];
    expect(suggestionsFromEntries(afterUserReply)).toEqual([]);
  });
});

it("reads backticks closed on their own line as inline code, not as a fence", () => {
  expect(markdownBlocks("```foo``` bar\n\n```ts\na\n\nb\n```").at(-1)).toContain("a\n\nb");
  expect(extractSuggestions('```foo``` bar\n\n```suggestions\n["Go"]\n```')).toEqual([{ label: "Go", text: "Go" }]);
});

it("closes a block only on a bare fence", () => {
  expect(markdownBlocks("````md\n````ts\n\nx\n````")).toHaveLength(1);
});
