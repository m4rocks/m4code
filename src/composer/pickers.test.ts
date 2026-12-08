import { describe, expect, it, vi } from "vitest";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Project } from "@/protocol/Project";

import type { NewSessionDraft } from "./controls.logic";
import { newSessionPickers } from "./pickers";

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
    ...overrides,
  };
}

const project: Project = {
  id: "p1",
  name: "app",
  path: "/work/app",
  branch: null,
  remote: null,
  trusted: true,
  addedAt: 0,
};

const draft: NewSessionDraft = {
  projectId: "p1",
  harness: "claude",
  model: "opus",
  effort: "high",
  permission: "full-access",
  worktree: false,
  side: false,
};

const codex = harness({
  harness: "codex",
  name: "Codex",
  models: [{ id: "gpt", name: "GPT" }],
  efforts: ["medium"],
  permissions: ["read-only", "auto"],
});

describe("newSessionPickers", () => {
  it("resets the model, level and permission to what a newly picked harness can run", () => {
    const onChange = vi.fn();
    const { pickers } = newSessionPickers({
      value: draft,
      onChange,
      projects: [project],
      harnesses: [harness(), codex],
    });
    pickers.find((picker) => picker.id === "harness")!.onPick("codex");
    expect(onChange).toHaveBeenCalledWith({
      harness: "codex",
      model: "gpt",
      effort: "medium",
      permission: "auto",
    });
  });

  it("disables the permissions the harness lacks and sums up project and model on the button", () => {
    const { pickers } = newSessionPickers({
      value: { ...draft, harness: "codex", model: "gpt", effort: null },
      onChange: vi.fn(),
      projects: [project],
      harnesses: [harness(), codex],
    });
    const permission = pickers.find((picker) => picker.id === "permission")!;
    expect(permission.choices.find((choice) => choice.value === "full-access")?.disabled).toBe(true);
    expect(pickers.filter((picker) => picker.inSummary).map((picker) => picker.current)).toEqual(["app", "GPT"]);
  });

  it("cannot put a session in a worktree before a project is picked", () => {
    const { toggles } = newSessionPickers({
      value: { ...draft, projectId: null },
      onChange: vi.fn(),
      projects: [project],
      harnesses: [harness()],
    });
    expect(toggles.find((toggle) => toggle.id === "worktree")?.disabled).toBe(true);
  });
});
