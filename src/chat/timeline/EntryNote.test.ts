import { describe, expect, it } from "vite-plus/test";

import type { EntryOrigin } from "@/protocol/EntryOrigin";

import { shownText } from "../message/retry.logic";
import { entryNote } from "./EntryNote";

describe("entryNote", () => {
  it("says when m4code carried a turn on by itself after a usage limit", () => {
    expect(entryNote({ kind: "limitHandoff", harness: "Codex" })?.label).toBe(
      "Handed off to Codex after the usage limit",
    );
    expect(entryNote({ kind: "limitResume" })?.label).toBe("Resumed after the usage window reset");
    expect(entryNote({ kind: "startupResume" })?.label).toBe("Resumed on startup");
  });

  it("handles legacy and unknown origins without breaking the message", () => {
    expect(entryNote({ kind: "steerRestart" } as unknown as EntryOrigin)?.label).toBe("Steered");
    expect(entryNote({ kind: "futureOrigin" } as unknown as EntryOrigin)).toBeNull();
    expect(entryNote({ kind: "constructor" } as unknown as EntryOrigin)).toBeNull();
  });

  it("names what a retry changed", () => {
    expect(entryNote({ kind: "retry", model: null, thinking: null })?.label).toBe("Retry");
    expect(entryNote({ kind: "retry", model: "Opus 5.5", thinking: null })?.label).toBe("Retry with Opus 5.5");
    expect(entryNote({ kind: "retry", model: null, thinking: "High" })?.label).toBe("Retry with High thinking");
    expect(entryNote({ kind: "retry", model: "Opus 5.5", thinking: "High" })?.label).toBe(
      "Retry with Opus 5.5 and High thinking",
    );
  });
});

describe("shownText", () => {
  it("leaves the retry prefix out only for a message marked as a retry", () => {
    const sent = "Please retry this request:\n\nadd the outline";
    expect(shownText(sent, { kind: "retry", model: null, thinking: null })).toBe("add the outline");
    expect(shownText(sent, null)).toBe(sent);
  });
});
