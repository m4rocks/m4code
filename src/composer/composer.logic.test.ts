import { describe, expect, it } from "vite-plus/test";

import { draftKey, mentionRows, moveDraft, readDraft, writeDraft, type DraftStorage } from "./composer.logic";

function memoryStorage(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("moveDraft", () => {
  it("carries a draft to the continued session's id and clears the old one", () => {
    const storage = memoryStorage();
    writeDraft(storage, "old-id", '{"content":[]}');

    moveDraft(storage, "old-id", "new-id");

    expect(readDraft(storage, "new-id")).toBe('{"content":[]}');
    expect(readDraft(storage, "old-id")).toBe("");
    expect(storage.data.has(draftKey("old-id"))).toBe(false);
  });

  it("leaves storage alone when the old session has no draft", () => {
    const storage = memoryStorage();

    moveDraft(storage, "old-id", "new-id");

    expect(storage.data.size).toBe(0);
  });

  it("does nothing when the id did not change", () => {
    const storage = memoryStorage();
    writeDraft(storage, "same-id", "text");

    moveDraft(storage, "same-id", "same-id");

    expect(readDraft(storage, "same-id")).toBe("text");
  });
});

describe("mentionRows", () => {
  it("drops symbols from an earlier search that the typed name no longer matches", () => {
    const symbol = (name: string) => ({ name, kind: "function", path: "src/a.ts", line: 1 });
    const rows = mentionRows({ query: "#open", paths: [], symbols: [symbol("open"), symbol("close"), symbol("reopen")], sessions: [] });
    expect(rows.map((row) => row.title)).toEqual(["open", "reopen"]);
  });
});
