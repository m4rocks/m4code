import { describe, expect, it } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";

import {
  harnessLabel,
  defaultHandoffTarget,
  limitKindHint,
  limitKindLabel,
  LIMIT_KINDS,
  toPolicy,
} from "./session.logic";

function info(overrides: Partial<HarnessInfo> = {}): HarnessInfo {
  return {
    harness: "claude",
    name: "Claude Code",
    enabled: true,
    problem: null,
    models: [],
    efforts: [],
    permissions: [],
    capabilities: [],
    steering: "active",
    steeringInterruptsTools: false,
    steeringAcceptsAttachments: true,
    commands: [],
    ...overrides,
  };
}

describe("harnessLabel", () => {
  it("writes each harness the way it writes itself", () => {
    expect(harnessLabel("claude")).toBe("Claude Code");
    expect(harnessLabel("opencode")).toBe("OpenCode");
  });
});

describe("limit kinds", () => {
  it("labels and explains every kind", () => {
    for (const kind of LIMIT_KINDS) {
      expect(limitKindLabel(kind).length).toBeGreaterThan(0);
      expect(limitKindHint(kind).length).toBeGreaterThan(0);
    }
    expect(limitKindLabel("handoff")).toBe("Hand off");
  });
});

describe("toPolicy", () => {
  const target = { harness: "codex" as const, model: "gpt-5" };

  it("builds the two policies that stay put", () => {
    expect(toPolicy("pause", target)).toEqual({ kind: "pause" });
    expect(toPolicy("autoResume", target)).toEqual({ kind: "autoResume" });
  });

  it("builds a handoff from its target", () => {
    expect(toPolicy("handoff", target)).toEqual({ kind: "handoff", harness: "codex", model: "gpt-5" });
    expect(toPolicy("handoff", { harness: "codex", model: null })).toEqual({
      kind: "handoff",
      harness: "codex",
      model: null,
    });
  });

  it("cannot hand off without a harness", () => {
    expect(toPolicy("handoff", null)).toBeNull();
  });
});

describe("defaultHandoffTarget", () => {
  it("picks the first harness that can run", () => {
    const target = defaultHandoffTarget([
      info({ harness: "claude", problem: "no sign-in" }),
      info({ harness: "codex" }),
      info({ harness: "opencode" }),
    ]);
    expect(target).toEqual({ harness: "codex", model: null });
  });

  it("keeps an enabled harness whose problem is only a warning", () => {
    expect(defaultHandoffTarget([info({ harness: "antigravity", problem: null })])).toEqual({
      harness: "antigravity",
      model: null,
    });
  });

  it("falls back to an enabled harness that has a problem", () => {
    expect(defaultHandoffTarget([info({ harness: "claude", problem: "no sign-in" })])).toEqual({
      harness: "claude",
      model: null,
    });
  });

  it("has nothing to offer with no harnesses", () => {
    expect(defaultHandoffTarget([])).toBeNull();
  });
});
