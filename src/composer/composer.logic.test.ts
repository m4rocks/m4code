import { describe, expect, it } from "vite-plus/test";

import { draftKey, mentionRows, type MentionSession, moveDraft, readDraft, writeDraft, type DraftStorage } from "./composer.logic";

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

  describe("sessions", () => {
    const session = (id: string, lastActivity: number, more: Partial<MentionSession> = {}): MentionSession => ({
      id, title: `Session ${id}`, project: "app", device: null, lastActivity, subagent: false, ...more,
    });
    const listed = (query: string, sessions: MentionSession[]) => mentionRows({ query, paths: [], symbols: [], sessions });

    it("offers the latest ones first, whichever computer they are on, and subagents last", () => {
      const here = [1, 2, 3, 4, 5, 6].map((at) => session(`here${at}`, at));
      const rows = listed("", [session("child", 99, { subagent: true }), ...here, session("away", 7, { device: "buzzard" })]);
      expect(rows.map((row) => row.title)).toEqual(["Session away", "Session here6", "Session here5", "Session here4", "Session here3"]);
    });

    it("puts a subagent last even when its title fits better", () => {
      const rows = listed("parser", [session("child", 9, { title: "Parser", subagent: true }), session("own", 1, { title: "Fix parser" })]);
      expect(rows.map((row) => row.title)).toEqual(["Fix parser", "Parser"]);
    });

    it("finds one by the device it is on, and says which that is", () => {
      const rows = listed("buzz", [session("here", 2), session("away", 1, { device: "buzzard" })]);
      expect(rows).toEqual([
        { key: "session:away", title: "Session away", subtitle: "session · app · buzzard", insert: { kind: "session", id: "away", title: "Session away", device: "buzzard" } },
      ]);
    });
  });
});

it("keeps the files the host matched loosely, after the ones that hold the typed text", () => {
  const rows = mentionRows({ query: "cview", paths: ["src/chat/ChatView.tsx", "src/cview.ts", "src/other.ts"], symbols: [], sessions: [] });
  expect(rows.map((row) => row.key)).toEqual(["file:src/cview.ts", "file:src/chat/ChatView.tsx"]);
});
