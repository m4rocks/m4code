import { describe, expect, it } from "vite-plus/test";

import { statusNotice } from "./notices.logic";

const name = (harness: string) => (harness === "codex" ? "Codex" : harness);

describe("statusNotice", () => {
  it("says what happens next when the usage limit was hit", () => {
    const thread = { status: "limited" as const, statusReason: "You've hit your 5-hour limit · resets 7:10pm" };
    expect(statusNotice(thread, { kind: "pause" }, name)).toEqual({
      kind: "limited",
      reason: "You've hit your 5-hour limit · resets 7:10pm",
      behavior: "Paused until you send a message",
    });
    expect(statusNotice(thread, { kind: "autoResume" }, name)).toMatchObject({
      behavior: "Carries on by itself when the window resets",
    });
    expect(statusNotice(thread, { kind: "handoff", harness: "codex", model: null }, name)).toMatchObject({
      behavior: "Hands off to Codex",
    });
  });

  it("shows a failure, and nothing for a session that is fine", () => {
    expect(statusNotice({ status: "failed", statusReason: null }, { kind: "pause" }, name)).toEqual({
      kind: "failed",
      reason: "The turn failed",
    });
    expect(statusNotice({ status: "idle", statusReason: null }, { kind: "pause" }, name)).toBeNull();
    expect(statusNotice(undefined, { kind: "pause" }, name)).toBeNull();
  });
});
