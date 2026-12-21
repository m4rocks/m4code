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
      tone: "limit",
      eyebrow: "Usage limit",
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
      tone: "info",
      eyebrow: null,
      active: false,
    });
  });
});

describe("noticeStep", () => {
  const plain = (text: string, error = false) => noticeStep({ text, error, event: null });

  it("names each informational notice from its event or, for older sessions, its wording", () => {
    expect(noticeStep({ text: "Compacting context...", error: false, event: { kind: "Compaction", active: true } }))
      .toEqual({ kind: "compaction", label: "compacting", active: true, boundary: true });
    expect(plain("Context compacted.")?.label).toBe("compacted");
    expect(plain("Handed off from Claude Code to Codex.")).toMatchObject({ kind: "handoff", label: "handed off", boundary: true });
    expect(plain("Followed the agent into worktree fix-login.")).toMatchObject({ kind: "worktree", label: "moved into worktree" });
    expect(plain("Moved from fix-login back to the main checkout.")?.label).toBe("moved to main checkout");
    expect(plain("Nudged the agent to consult the advisor (repeating tool calls).")).toMatchObject({ kind: "advisor", boundary: false });
    expect(plain("Usage pacing is ahead (+18 pts on 5-hour, 42% used) — told the agent.")?.label).toBe("usage pacing");
    expect(plain("Usage pacing is running high (+18 pts on 5-hour, 42% used) — reminded the agent.")?.label).toBe("usage pacing");
    expect(plain("Approaching the 7-day usage limit (91%) — told the agent.")?.label).toBe("near usage limit");
    expect(plain("Moved to laptop (session 42).")).toBeNull();
    expect(plain("Moved to laptop (session advisor).")).toBeNull();
  });

  it("leaves what the reader may act on, fresh-session links and subagents as notices of their own", () => {
    expect(plain("Context compaction failed: Conversation too long.", true)).toBeNull();
    expect(plain("Stopped.")).toBeNull();
    expect(plain("You have hit your usage limit. Resets at 5pm.", true)).toBeNull();
    expect(plain("Usage limit reached.")).toBeNull();
    expect(plain('Continued from "Fix login". Handoff summary loaded.')).toBeNull();
    expect(plain("Spawned subagent Audit (Codex).")).toBeNull();
  });
});
