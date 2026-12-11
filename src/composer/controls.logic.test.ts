import { describe, expect, it } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Project } from "@/protocol/Project";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import {
  availableHarnesses,
  choiceName,
  configOption,
  currentMode,
  defaultEffort,
  defaultPermission,
  effortLabel,
  initialNewSession,
  modeChoices,
  modeName,
  permissionChoice,
  recentProjectId,
} from "./controls.logic";

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "t1",
    projectId: "p1",
    cwd: "/work/one",
    title: "A session",
    harness: "claude",
    model: null,
    effort: null,
    permission: null,
    status: "idle",
    statusReason: null,
    createdAt: 0,
    lastActivity: 0,
    lastVisitedAt: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    archivedAt: null,
    position: null,
    parentId: null,
    side: false,
    worktree: null,
    tokens: 0,
    costUsd: null,
    context: null,
    ...overrides,
  };
}

function project(id: string, addedAt = 0): Project {
  return {
    id,
    name: id,
    path: `/work/${id}`,
    branch: null,
    remote: null,
    trusted: true,
    addedAt,
  };
}

function harness(overrides: Partial<HarnessInfo> = {}): HarnessInfo {
  return {
    harness: "claude",
    name: "Claude Code",
    enabled: true,
    problem: null,
    models: [{ id: "opus", name: "Opus" }],
    efforts: ["low", "high"],
    permissions: ["read-only", "auto", "full-access"],
    capabilities: [],
    steering: "active",
    steeringInterruptsTools: false,
    steeringAcceptsAttachments: true,
    commands: [],
    ...overrides,
  };
}

function state(overrides: Partial<ThreadState> = {}): ThreadState {
  return {
    plan: [],
    commands: [{ name: "compact", description: "Summarise" }],
    config: [
      {
        id: "model",
        name: "Model",
        category: "model",
        current: "opus",
        choices: [
          ["opus", "Opus"],
          ["sonnet", "Sonnet"],
        ],
      },
      {
        id: "thought",
        name: "Thinking",
        category: "thought_level",
        current: "high",
        choices: [
          ["low", "Low"],
          ["high", "High"],
        ],
      },
    ],
    modes: [],
    mode: null,
    cacheUsage: {
      turns: 0,
      input_tokens: 0,
      cached_read_tokens: 0,
      cached_write_tokens: 0,
      output_tokens: 0,
      last_input_tokens: 0,
      last_cached_read_tokens: 0,
      last_cached_write_tokens: 0,
    },
    pending: [],
    queued: [],
    turnStartedAt: null,
    checkpoints: [],
    turns: [],
    configErrors: [],
    attachedGithub: [],
    ...overrides,
  };
}

describe("permissions", () => {
  it("names each permission the way the host does", () => {
    expect(permissionChoice("read-only").label).toBe("Read-only");
    expect(permissionChoice("full-access").label).toBe("Full Access");
  });

  it("falls back to Auto for a session that never chose", () => {
    expect(permissionChoice(null).value).toBe("auto");
  });

  it("defaults a new session to Auto when the harness offers it", () => {
    expect(defaultPermission(harness(), null)).toBe("auto");
    expect(defaultPermission(harness({ permissions: ["read-only"] }), null)).toBe("read-only");
    expect(defaultPermission(null, null)).toBe("auto");
  });

  it("defaults a new session to the Settings mode where the harness offers it", () => {
    expect(defaultPermission(harness({ permissions: ["read-only", "auto", "full-access"] }), "full-access")).toBe(
      "full-access",
    );
    expect(defaultPermission(harness({ permissions: ["read-only", "auto"] }), "full-access")).toBe("auto");
  });
});

describe("config options", () => {
  it("finds the model and thinking options by category", () => {
    expect(configOption(state(), "model")?.current).toBe("opus");
    expect(configOption(state(), "thought_level")?.name).toBe("Thinking");
    expect(configOption(state(), "speed")).toBeNull();
    expect(configOption(null, "model")).toBeNull();
  });

  it("shows a value by its label, or the raw value when the choice is gone", () => {
    expect(choiceName(configOption(state(), "model"), "sonnet")).toBe("Sonnet");
    expect(choiceName(configOption(state(), "model"), "custom")).toBe("custom");
    expect(choiceName(null, "opus")).toBeNull();
  });
});

describe("modes", () => {
  it("prefers the ACP mode list", () => {
    const withModes = state({
      modes: [
        ["plan", "Plan"],
        ["edit", "Edit"],
      ],
      mode: "edit",
    });
    expect(modeChoices(withModes)).toEqual([
      ["plan", "Plan"],
      ["edit", "Edit"],
    ]);
    expect(currentMode(withModes)).toBe("edit");
    expect(modeName(withModes)).toBe("Edit");
  });

  it("reads a harness that reports its mode as a config option", () => {
    const viaConfig = state({
      config: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          current: "acceptEdits",
          choices: [["acceptEdits", "Accept edits"]],
        },
      ],
    });
    expect(modeChoices(viaConfig)).toEqual([["acceptEdits", "Accept edits"]]);
    expect(currentMode(viaConfig)).toBe("acceptEdits");
    expect(modeName(viaConfig)).toBe("Accept edits");
  });

  it("is empty without a mode", () => {
    expect(modeChoices(null)).toEqual([]);
    expect(modeChoices(state())).toEqual([]);
    expect(modeName(state())).toBeNull();
  });
});

describe("harness choices", () => {
  it("offers only harnesses that can run", () => {
    const all = [
      harness(),
      harness({ harness: "codex", name: "Codex", problem: "The codex CLI is missing" }),
      harness({ harness: "opencode", name: "OpenCode", enabled: false }),
    ];
    expect(availableHarnesses(all).map((info) => info.name)).toEqual(["Claude Code"]);
  });

  it("starts a new session at a named thinking level", () => {
    const offered = harness({ efforts: ["low", "medium", "high"] });
    expect(defaultEffort(offered, "high")).toBe("high");
    expect(defaultEffort(offered, null)).toBe("medium");
    expect(defaultEffort(offered, "max")).toBe("medium");
    expect(defaultEffort(harness({ efforts: ["low", "high", "max"] }), null)).toBe("high");
    expect(defaultEffort(harness({ efforts: [] }), "high")).toBeNull();
  });

  it("names thinking levels", () => {
    expect(effortLabel("xhigh")).toBe("Extra high");
  });
});

describe("recentProjectId", () => {
  it("picks the project of the most recently active session", () => {
    const projects = [project("p1", 1), project("p2", 2)];
    const threads = [
      thread({ id: "a", projectId: "p1", lastActivity: 100 }),
      thread({ id: "b", projectId: "p2", lastActivity: 300 }),
    ];
    expect(recentProjectId(projects, threads)).toBe("p2");
  });

  it("ignores sessions whose project is gone", () => {
    const projects = [project("p1", 1), project("p2", 2)];
    expect(recentProjectId(projects, [thread({ projectId: "gone", lastActivity: 900 })])).toBe("p2");
  });

  it("falls back to the newest project, and to null without any", () => {
    expect(recentProjectId([project("p1", 5), project("p2", 9)], [])).toBe("p2");
    expect(recentProjectId([], [])).toBeNull();
  });
});

describe("initialNewSession", () => {
  const projects = [project("p1", 1), project("p2", 2)];
  const harnesses = [harness(), harness({ harness: "codex", name: "Codex", enabled: false })];

  it("starts on the most recent project and the first harness that can run", () => {
    const draft = initialNewSession({
      projects,
      threads: [thread({ projectId: "p2", lastActivity: 50 })],
      harnesses,
      permission: null,
    });
    expect(draft).toEqual({
      projectId: "p2",
      harness: "claude",
      model: "opus",
      effort: null,
      permission: "auto",
      worktree: false,
    });
  });

  it("takes a preferred project that still exists", () => {
    const preferred = initialNewSession({
      projects,
      threads: [],
      harnesses,
      preferredProjectId: "p1",
      permission: null,
    });
    expect(preferred.projectId).toBe("p1");
    const missing = initialNewSession({
      projects,
      threads: [],
      harnesses,
      preferredProjectId: "gone",
      permission: null,
    });
    expect(missing.projectId).toBe("p2");
  });

  it("leaves the harness empty when none can run", () => {
    const draft = initialNewSession({
      projects,
      threads: [],
      harnesses: [harness({ problem: "Not signed in" })],
      permission: null,
    });
    expect(draft.harness).toBeNull();
    expect(draft.model).toBeNull();
  });
});
