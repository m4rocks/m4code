import { describe, expect, it } from "vitest";

import type { Command } from "@/protocol/Command";

import {
  clampIndex,
  detectTrigger,
  draftKey,
  hasSendableContent,
  isBusy,
  mentionRows,
  modifierLabel,
  readDraft,
  replaceTrigger,
  resolveKeyIntent,
  slashRows,
  stepIndex,
  writeDraft,
  type DraftStorage,
  type KeyPress,
} from "./composer.logic";

function press(overrides: Partial<KeyPress> = {}): KeyPress {
  return {
    key: "Enter",
    shiftKey: false,
    modKey: false,
    working: false,
    composing: false,
    menu: false,
    ...overrides,
  };
}

function memoryStorage(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("resolveKeyIntent", () => {
  it("sends on Enter when the session is idle", () => {
    expect(resolveKeyIntent(press())).toBe("send");
  });

  it("breaks the line on Shift+Enter", () => {
    expect(resolveKeyIntent(press({ shiftKey: true }))).toBe("newline");
    expect(resolveKeyIntent(press({ shiftKey: true, working: true }))).toBe("newline");
  });

  it("queues on Enter and steers on Mod+Enter while the agent works", () => {
    expect(resolveKeyIntent(press({ working: true }))).toBe("queue");
    expect(resolveKeyIntent(press({ working: true, modKey: true }))).toBe("steer");
  });

  it("leaves enter to an input method while it composes", () => {
    expect(resolveKeyIntent(press({ composing: true }))).toBe("none");
    expect(resolveKeyIntent(press({ composing: true, menu: true }))).toBe("none");
  });

  it("hands the menu its keys", () => {
    expect(resolveKeyIntent(press({ menu: true }))).toBe("menu");
    expect(resolveKeyIntent(press({ key: "ArrowDown", menu: true }))).toBe("menu");
    expect(resolveKeyIntent(press({ key: "Escape", menu: true }))).toBe("menu");
  });

  it("ignores every other key", () => {
    expect(resolveKeyIntent(press({ key: "a" }))).toBe("none");
    expect(resolveKeyIntent(press({ key: "ArrowDown" }))).toBe("none");
  });
});

describe("isBusy", () => {
  it("counts a pending approval as busy", () => {
    // The turn is still holding the session, so Enter has to queue and Stop has to stay reachable.
    expect(isBusy("needsYou")).toBe(true);
    expect(isBusy("working")).toBe(true);
    expect(isBusy("starting")).toBe(true);
    expect(isBusy("idle")).toBe(false);
    expect(isBusy("failed")).toBe(false);
    expect(isBusy(null)).toBe(false);
  });
});

describe("modifierLabel", () => {
  it("names the platform's modifier", () => {
    expect(modifierLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("⌘");
    expect(modifierLabel("Mozilla/5.0 (X11; Linux x86_64)")).toBe("Ctrl");
  });
});

describe("detectTrigger", () => {
  it("opens the slash menu at the start of the message", () => {
    expect(detectTrigger("/", 1)).toEqual({ kind: "slash", query: "", start: 0, end: 1 });
    expect(detectTrigger("/co", 3)).toEqual({ kind: "slash", query: "co", start: 0, end: 3 });
  });

  it("closes the slash menu once the command has an argument or a space", () => {
    expect(detectTrigger("/compact now", 12)).toBeNull();
    expect(detectTrigger("please /compact", 15)).toBeNull();
  });

  it("opens the mention menu on a word that starts with @", () => {
    expect(detectTrigger("look at @src/", 13)).toEqual({
      kind: "mention",
      query: "src/",
      start: 8,
      end: 13,
    });
    expect(detectTrigger("@", 1)).toEqual({ kind: "mention", query: "", start: 0, end: 1 });
  });

  it("ignores an @ inside a word and a mention followed by a space", () => {
    expect(detectTrigger("mail me@example", 15)).toBeNull();
    expect(detectTrigger("@src/main.rs here", 17)).toBeNull();
  });

  it("reads only up to the caret", () => {
    expect(detectTrigger("@src/main.rs", 5)).toEqual({
      kind: "mention",
      query: "src/",
      start: 0,
      end: 5,
    });
  });
});

describe("replaceTrigger", () => {
  it("swaps the mention token and leaves the caret after it", () => {
    const trigger = detectTrigger("read @src/ma", "read @src/ma".length);
    expect(trigger).not.toBeNull();
    const next = replaceTrigger("read @src/ma now", trigger!, "@src/main.rs ");
    expect(next.text).toBe("read @src/main.rs  now");
    expect(next.caret).toBe("read @src/main.rs ".length);
  });

  it("swaps a slash command", () => {
    const next = replaceTrigger("/co", { kind: "slash", query: "co", start: 0, end: 3 }, "/compact ");
    expect(next.text).toBe("/compact ");
    expect(next.caret).toBe(9);
  });
});

const COMMANDS: Command[] = [
  { name: "compact", description: "Summarise the conversation" },
  { name: "clear", description: "Start over" },
  { name: "review", description: "Review the diff" },
];

describe("slashRows", () => {
  it("lists every command for an empty query", () => {
    expect(slashRows(COMMANDS, "").map((row) => row.title)).toEqual([
      "/compact",
      "/clear",
      "/review",
    ]);
  });

  it("keeps prefix matches ahead of the rest", () => {
    expect(slashRows(COMMANDS, "c").map((row) => row.title)).toEqual(["/compact", "/clear"]);
    expect(slashRows(COMMANDS, "v").map((row) => row.title)).toEqual(["/review"]);
    expect(slashRows(COMMANDS, "rev").map((row) => row.title)).toEqual(["/review"]);
  });

  it("inserts the command with a trailing space", () => {
    expect(slashRows(COMMANDS, "clear")[0].insert).toBe("/clear ");
  });
});

describe("mentionRows", () => {
  it("splits the path into a name and its folder", () => {
    const [row] = mentionRows(["src/composer/Composer.tsx"], "Composer");
    expect(row.title).toBe("Composer.tsx");
    expect(row.subtitle).toBe("src/composer");
    expect(row.insert).toBe("@src/composer/Composer.tsx ");
  });

  it("puts the shortest matching paths first", () => {
    const rows = mentionRows(["src/a/b/deep.ts", "src/deep.ts"], "deep");
    expect(rows.map((row) => row.title)).toEqual(["deep.ts", "deep.ts"]);
    expect(rows[0].subtitle).toBe("src");
  });

  it("keeps a root file's subtitle empty", () => {
    expect(mentionRows(["README.md"], "read")[0].subtitle).toBe("");
  });
});

describe("stepIndex and clampIndex", () => {
  it("wraps around both ends", () => {
    expect(stepIndex(0, -1, 3)).toBe(2);
    expect(stepIndex(2, 1, 3)).toBe(0);
    expect(stepIndex(1, 1, 3)).toBe(2);
  });

  it("stays at zero for an empty list", () => {
    expect(stepIndex(0, 1, 0)).toBe(0);
    expect(clampIndex(4, 0)).toBe(0);
  });

  it("pulls an index back inside a shorter list", () => {
    expect(clampIndex(6, 3)).toBe(2);
    expect(clampIndex(-2, 3)).toBe(0);
  });
});

describe("hasSendableContent", () => {
  it("needs text or an attachment", () => {
    expect(hasSendableContent("hi", 0)).toBe(true);
    expect(hasSendableContent("   ", 1)).toBe(true);
    expect(hasSendableContent("", 0)).toBe(false);
  });
});

describe("drafts", () => {
  it("keys each session and the new-session box apart", () => {
    expect(draftKey("abc")).toBe("m4code.composer.draft.abc");
    expect(draftKey(null)).toBe("m4code.composer.draft.new");
  });

  it("round-trips a draft", () => {
    const storage = memoryStorage();
    writeDraft(storage, "abc", "half a thought");
    expect(readDraft(storage, "abc")).toBe("half a thought");
    expect(readDraft(storage, "other")).toBe("");
  });

  it("forgets a draft that became empty", () => {
    const storage = memoryStorage();
    writeDraft(storage, "abc", "text");
    writeDraft(storage, "abc", "  \n ");
    expect(storage.data.size).toBe(0);
  });

  it("survives storage that throws or is missing", () => {
    const broken: DraftStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readDraft(null, "abc")).toBe("");
    expect(readDraft(broken, "abc")).toBe("");
    expect(() => writeDraft(broken, "abc", "text")).not.toThrow();
  });
});
