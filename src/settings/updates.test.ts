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
