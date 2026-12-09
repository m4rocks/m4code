import { describe, expect, it, vi } from "vitest";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Project } from "@/protocol/Project";

import { effortLabel, type NewSessionDraft } from "./controls.logic";
import { newSessionPicker } from "./pickers";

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

function picker(value: NewSessionDraft, onChange = vi.fn()) {
  return newSessionPicker({ value, onChange, projects: [project], harnesses: [harness(), codex] });
}

describe("newSessionPicker", () => {
  it("resets the model, level and permission to what a newly picked harness can run", () => {
    const onChange = vi.fn();
    const model = newSessionPicker({
      value: draft,
      onChange,
      projects: [project],
      harnesses: [harness(), codex],
    });

    const gpt = model.models.find((choice) => choice.harness === "codex" && choice.id === "gpt");
    expect(gpt).toBeDefined();
    model.onPickModel(gpt!);

    expect(onChange).toHaveBeenCalledWith({
      harness: "codex",
      model: "gpt",
      effort: "medium",
      permission: "auto",
    });
  });

  it("refuses a permission the picked harness does not offer", () => {
    const model = picker({ ...draft, harness: "codex", model: "gpt", effort: "medium", permission: "auto" });
    const permission = model.rows.find((row) => row.id === "permission")!;

    expect(permission.value).toBe("auto");
    expect(permission.choices.find((choice) => choice.value === "full-access")?.refusal).toBe(
      "Unavailable for this harness",
    );
    expect(permission.choices.find((choice) => choice.value === "auto")?.refusal).toBeUndefined();
  });

  it("cannot put a session in a worktree before a project is picked", () => {
    expect(picker({ ...draft, projectId: null }).toggles.find((toggle) => toggle.id === "worktree")?.disabled).toBe(
      true,
    );
    expect(picker(draft).toggles.find((toggle) => toggle.id === "worktree")?.disabled).toBe(false);
  });

  it("names the model on the button with the level beside it", () => {
    const model = picker(draft);

    expect(model.modelName).toBe("Opus");
    expect(model.effortName).toBe(effortLabel("high"));
  });

  it("offers every project to start in", () => {
    const onChange = vi.fn();
    const model = picker(draft, onChange);

    expect(model.project?.choices).toEqual([{ value: "p1", label: "app" }]);
    model.project!.onPick("p1");
    expect(onChange).toHaveBeenCalledWith({ projectId: "p1" });
  });
});
