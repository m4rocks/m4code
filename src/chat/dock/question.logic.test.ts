import { describe, expect, it } from "vite-plus/test";

import type { ElicitationField } from "@/protocol/ElicitationField";

import { collectAnswers } from "./question.logic";

function field(overrides: Partial<ElicitationField>): ElicitationField {
  return { title: "A field", field: "a", kind: "Text", options: [], note: null, ...overrides };
}

describe("collectAnswers", () => {
  it("defaults an untouched switch to off", () => {
    const answers = collectAnswers([field({ field: "force", kind: "Boolean" })], {});
    expect(answers).toEqual({ force: false });
  });

  it("keeps a switch the reader turned on", () => {
    const answers = collectAnswers([field({ field: "force", kind: "Boolean" })], { force: true });
    expect(answers).toEqual({ force: true });
  });

  it("leaves an untouched text or choice out", () => {
    const fields = [
      field({ field: "name", kind: "Text" }),
      field({ field: "mode", kind: "Choice" }),
      field({ field: "tags", kind: "MultiChoice" }),
    ];
    expect(collectAnswers(fields, { name: "   ", tags: [] })).toEqual({});
  });

  it("sends what was filled in", () => {
    const fields = [
      field({ field: "name", kind: "Text" }),
      field({ field: "tags", kind: "MultiChoice" }),
    ];
    expect(collectAnswers(fields, { name: "ship it", tags: ["a", "b"] })).toEqual({
      name: "ship it",
      tags: ["a", "b"],
    });
  });
});
