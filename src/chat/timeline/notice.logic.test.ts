import { describe, expect, it } from "vite-plus/test";

import { classifyNotice, noticeStep } from "./notice.logic";

describe("classifyNotice", () => {
  it("classifies usage pacing notices with the warning limit tone", () => {
    expect(
      classifyNotice({
        text: "Usage pacing is ahead (+18 pts on 5-hour, 42% used) — told the agent.",
        error: false,
        event: null,
      }),
    ).toEqual({
      kind: "limit",
      active: false,
    });
  });

  it("classifies advisor nudges as subtle info notices", () => {
    expect(
      classifyNotice({
        text: "Nudged the agent to consult the advisor (3 consecutive tool failures).",
        error: false,
        event: null,
      }),
    ).toEqual({
      kind: "info",
      active: false,
    });
  });
});

describe("noticeStep", () => {
  const plain = (text: string, error = false) => noticeStep({ text, error, event: null });

  it("makes steps of the small notices only, from their wording", () => {
    expect(plain("Nudged the agent to consult the advisor (repeating tool calls).")).toEqual({ kind: "advisor", label: "advisor nudged" });
    expect(plain("Usage pacing is ahead (+18 pts on 5-hour, 42% used) — told the agent.")?.label).toBe("usage pacing");
    expect(plain("Usage pacing is running high (+18 pts on 5-hour, 42% used) — reminded the agent.")?.label).toBe("usage pacing");
    expect(plain("Approaching the 7-day usage limit (91%) — told the agent.")?.label).toBe("near usage limit");
  });

  it("leaves everything else as a row of its own", () => {
    expect(noticeStep({ text: "Compacting context...", error: false, event: { kind: "Compaction", active: true } })).toBeNull();
    for (const text of [
      "Context compacted.",
      "Handed off from Claude Code to Codex.",
      "Followed the agent into worktree fix-login.",
      "Moved from fix-login back to the main checkout.",
      "Moved to laptop (session 42).",
      "Stopped.",
      "Usage limit reached.",
      'Continued from "Fix login". Handoff summary loaded.',
      "Spawned subagent Audit (Codex).",
      "Resumed subagent Audit (Codex).",
    ]) expect(plain(text), text).toBeNull();
    expect(plain("Context compaction failed: Conversation too long.", true)).toBeNull();
    expect(plain("You have hit your usage limit. Resets at 5pm.", true)).toBeNull();
  });
});
