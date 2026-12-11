import { describe, expect, it } from "vite-plus/test";

import { classifyNotice, harnessOf } from "./notice.logic";

describe("classifyNotice", () => {
  it("marks error notices as error even when they belong to a lifecycle event", () => {
    expect(
      classifyNotice({
        text: "Handoff failed.",
        error: true,
        event: { kind: "Handoff", active: false },
      }),
    ).toEqual({ kind: "error", tone: "error", eyebrow: "Error", active: false });
  });

  it("shows a turn that failed on the usage limit as a limit, not an error", () => {
    for (const text of [
      "You've hit your 5-hour limit · resets 7:10pm (Europe/Bucharest)",
      "You've reached your 5-hour limit.",
      "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 56m9s.",
      "rate_limit_error: 429",
      "429 Too Many Requests",
    ]) {
      expect(classifyNotice({ text, error: true, event: null })).toEqual({
        kind: "limit",
        tone: "limit",
        eyebrow: "Usage limit",
        active: false,
      });
    }
  });

  it("classifies handoff notices from event metadata or text", () => {
    expect(
      classifyNotice({
        text: "Handing over to Antigravity…",
        error: false,
        event: { kind: "Handoff", active: true },
      }),
    ).toEqual({ kind: "handoff", tone: "handoff", eyebrow: "Handing off", active: true });

    expect(
      classifyNotice({
        text: "Handed off from Claude Code to Antigravity.",
        error: false,
        event: null,
      }),
    ).toEqual({ kind: "handoff", tone: "handoff", eyebrow: "Handoff", active: false });
  });

  it("classifies compaction, fresh session, rate limit, stopped, and generic info notices", () => {
    expect(
      classifyNotice({
        text: "Compacting context…",
        error: false,
        event: { kind: "Compaction", active: true },
      }),
    ).toMatchObject({ kind: "compaction", tone: "compaction", active: true });

    expect(
      classifyNotice({ text: "Compacted.", error: false, event: null }),
    ).toMatchObject({ kind: "compaction", tone: "compaction", active: false });

    expect(
      classifyNotice({ text: "Continued from Fix the build.", error: false, event: null }),
    ).toMatchObject({ kind: "fresh", tone: "fresh", eyebrow: "Fresh session" });

    expect(
      classifyNotice({ text: "Usage limit reached — resets at 18:00.", error: false, event: null }),
    ).toMatchObject({ kind: "limit", tone: "limit", eyebrow: "Usage limit" });

    expect(
      classifyNotice({ text: "Stopped.", error: false, event: null }),
    ).toMatchObject({ kind: "stopped", tone: "stopped", eyebrow: null });

    expect(
      classifyNotice({ text: "Session reconnected.", error: false, event: null }),
    ).toMatchObject({ kind: "info", tone: "info", eyebrow: null });
  });
});

describe("harnessOf", () => {
  it("recognises known harness keys and rejects unknown ones", () => {
    expect(harnessOf("claude")).toBe("claude");
    expect(harnessOf("antigravity")).toBe("antigravity");
    expect(harnessOf("codex")).toBe("codex");
    expect(harnessOf("opencode")).toBe("opencode");
    expect(harnessOf("unknown")).toBeNull();
  });
});
