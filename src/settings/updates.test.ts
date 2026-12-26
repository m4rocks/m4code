import { describe, expect, it } from "vite-plus/test";

import { agentUpdate, installableUpdate, upgradeAvailable } from "./updates";

describe("coding agent updates", () => {
  it.each([
    ["1.9.9", "1.10.0", true],
    ["2.0.0", "1.99.0", false],
    ["1.2.3", "1.2.3", false],
    ["1.2.3-beta", "1.2.4", false],
    [null, "1.0.0", false],
    ["1.0.0", null, false],
  ] as const)("compares %s with %s", (current, latest, expected) => {
    expect(upgradeAvailable({ current, latest, command: null })).toBe(expected);
  });

  it("offers only upgrades with a command to run", () => {
    expect(installableUpdate({ current: "1.0.0", latest: "1.1.0", command: "npm install -g x" })).toBe(true);
    expect(installableUpdate({ current: "1.0.0", latest: "1.1.0", command: null })).toBe(false);
    expect(installableUpdate({ current: "1.1.0", latest: "1.1.0", command: "npm install -g x" })).toBe(false);
    expect(installableUpdate(null)).toBe(false);
    expect(installableUpdate("update check failed")).toBe(false);
    expect(installableUpdate(undefined)).toBe(false);
  });

  it("never offers self-updating CLIs as installable (S6)", () => {
    expect(
      installableUpdate({ current: "1.5.29", latest: "1.6.0", command: "npm install -g x", selfUpdates: true }),
    ).toBe(false);
  });

  it("returns a tone for live harness states (P1)", () => {
    const live = {
      harness: "claude" as const,
      name: "Claude Code",
      current: "2.1.4",
      latest: "2.2.0",
      canUpdate: true,
      selfUpdates: false,
      status: "ready" as const,
      waitingSessions: 0,
      error: null,
      checkedAt: 1,
    };
    const { status, tone } = agentUpdate(undefined, "claude", live);
    expect(status).toBe("2.1.4 → 2.2.0");
    expect(tone).toBe("ready");
  });

  it("returns no status for missing harnesses when authoritative (S7)", () => {
    const report = {
      checking: false,
      agents: { codex: { current: "1.0.0", latest: "1.1.0", command: "npm install -g x" } },
    };
    // Authoritative host: codex is not in the live data → stale report entry is not resurrected.
    const { status } = agentUpdate(report, "codex", null, true);
    expect(status).toBeNull();
    // Non-authoritative: falls back to the report.
    const fallback = agentUpdate(report, "codex", null, false);
    expect(fallback.status).toBe("1.0.0 · latest 1.1.0");
  });

  it("explains a self-updating CLI instead of offering its installer", () => {
    const report = {
      checking: false,
      agents: { antigravity: { current: "1.5.29", latest: "1.6.0", command: null, selfUpdates: true } },
    };
    const { status, update } = agentUpdate(report, "antigravity");
    expect(status).toBe("1.5.29 · latest 1.6.0 · updates automatically in the background");
    expect(update?.command).toBeNull();
  });

  it("keeps the plain version gap for harnesses with an installer", () => {
    const report = {
      checking: false,
      agents: { codex: { current: "1.0.0", latest: "1.1.0", command: "npm install -g @openai/codex" } },
    };
    const { status, update } = agentUpdate(report, "codex");
    expect(status).toBe("1.0.0 · latest 1.1.0");
    expect(update?.command).toBe("npm install -g @openai/codex");
  });
});
