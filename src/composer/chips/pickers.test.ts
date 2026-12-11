import { describe, expect, it, vi } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import { api } from "@/runtime/api";

import { effortLabel, type NewSessionDraft } from "../controls.logic";
import { newSessionPicker, stepChoice, threadPicker } from "./pickers";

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

const draft: NewSessionDraft = {
  projectId: "p1",
  harness: "claude",
  model: "opus",
  effort: "high",
  permission: "full-access",
  worktree: false,
};

const codex = harness({
  harness: "codex",
  name: "Codex",
  models: [{ id: "gpt", name: "GPT" }],
  efforts: ["medium"],
  permissions: ["read-only", "auto"],
});

const NO_DEFAULTS = { effort: null, permission: null };

function picker(value: NewSessionDraft, onChange = vi.fn()) {
  return newSessionPicker({ value, onChange, harnesses: [harness(), codex], defaults: NO_DEFAULTS });
}

describe("newSessionPicker", () => {
  it("resets the model, level and permission to what a newly picked harness can run", () => {
    const onChange = vi.fn();
    const model = newSessionPicker({
      value: draft,
      onChange,
      harnesses: [harness(), codex],
      defaults: NO_DEFAULTS,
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

  it("falls back to the Settings defaults for what a newly picked harness can't keep", () => {
    const onChange = vi.fn();
    const wide = harness({ harness: "codex", name: "Codex", efforts: ["low", "medium", "xhigh"], permissions: ["auto", "full-access"] });
    const model = newSessionPicker({
      value: { ...draft, effort: "max", permission: "read-only" },
      onChange,
      harnesses: [harness(), wide],
      defaults: { effort: "xhigh", permission: "full-access" },
    });
    model.onPickModel(model.models.find((choice) => choice.harness === "codex")!);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ effort: "xhigh", permission: "full-access" }));
  });

  it("offers the harness's thinking levels as the slider's steps", () => {
    const onChange = vi.fn();
    const model = picker(draft, onChange);

    expect(model.thinking?.choices.map((choice) => choice.value)).toEqual(["low", "high"]);
    expect(model.thinking?.value).toBe("high");
    model.thinking!.onPick("low");
    expect(onChange).toHaveBeenCalledWith({ effort: "low" });
  });

  it("has no thinking slider for a harness without levels", () => {
    expect(newSessionPicker({ value: draft, onChange: vi.fn(), harnesses: [harness({ efforts: [] })], defaults: NO_DEFAULTS }).thinking).toBeNull();
  });

  it("names the model on the button with the level beside it", () => {
    const model = picker(draft);

    expect(model.modelName).toBe("Opus");
    expect(model.effortName).toBe(effortLabel("high"));
  });
});

describe("stepChoice", () => {
  const row = {
    id: "thinking",
    label: "Thinking",
    value: "medium",
    choices: ["low", "medium", "high"].map((value) => ({ value, label: value })),
    onPick: () => {},
  };

  it("steps one level either way", () => {
    expect(stepChoice(row, -1)).toBe("low");
    expect(stepChoice(row, 1)).toBe("high");
  });

  it("stays put at either end", () => {
    expect(stepChoice({ ...row, value: "high" }, 1)).toBeNull();
    expect(stepChoice({ ...row, value: "low" }, -1)).toBeNull();
  });
});

describe("threadPicker", () => {
  it("never names the agent's own default entry while the asked-for model lands", () => {
    const model = threadPicker({
      threadId: "t1",
      summary: { harness: "claude", model: "opus" } as Parameters<typeof threadPicker>[0]["summary"],
      state: {
        modes: [],
        mode: null,
        config: [
          {
            id: "model",
            name: "Model",
            category: "model",
            current: "default",
            choices: [
              ["default", "Default (recommended)"],
              ["opus", "Opus"],
            ],
          },
        ],
      } as unknown as Parameters<typeof threadPicker>[0]["state"],
      harnesses: [harness()],
    });

    expect(model.modelName).toBe("Opus");
    expect(model.models.map((choice) => choice.id)).not.toContain("default");
  });

  it("hides models excluded in Settings even when the live agent reports them, while still naming the active model", () => {
    const model = threadPicker({
      threadId: "t1",
      summary: { harness: "claude", model: "haiku" } as Parameters<typeof threadPicker>[0]["summary"],
      state: {
        modes: [],
        mode: null,
        config: [
          {
            id: "model",
            name: "Model",
            category: "model",
            current: "haiku",
            choices: [
              ["default", "Default (recommended)"],
              ["opus", "Opus"],
              ["sonnet", "Sonnet"],
              ["haiku", "Haiku"],
            ],
          },
        ],
      } as unknown as Parameters<typeof threadPicker>[0]["state"],
      harnesses: [harness({ models: [{ id: "opus", name: "Opus" }] })],
    });

    expect(model.models.map((choice) => choice.id)).toEqual(["opus"]);
    expect(model.modelName).toBe("Haiku");
  });

  it("leaves the agent's own default thinking level out of the levels it offers", () => {
    const model = threadPicker({
      threadId: "t1",
      summary: { harness: "claude", model: "opus", effort: null } as Parameters<typeof threadPicker>[0]["summary"],
      state: {
        modes: [],
        mode: null,
        config: [
          {
            id: "effort",
            name: "Thinking",
            category: "thought_level",
            current: "default",
            choices: [
              ["default", "Default"],
              ["low", "Low"],
              ["high", "High"],
            ],
          },
        ],
      } as unknown as Parameters<typeof threadPicker>[0]["state"],
      harnesses: [harness()],
    });

    expect(model.thinking?.choices.map((choice) => choice.value)).toEqual(["low", "high"]);
    expect(model.thinking?.value).toBe("");
    expect(model.effortName).toBeNull();
  });

  it("falls back to the harness catalog's thinking levels while live session state is closed or loading", () => {
    const model = threadPicker({
      threadId: "t1",
      summary: { harness: "claude", model: "opus", effort: "high" } as Parameters<typeof threadPicker>[0]["summary"],
      state: null,
      harnesses: [harness()],
    });

    expect(model.thinking?.choices.map((choice) => choice.value)).toEqual(["low", "high"]);
    expect(model.thinking?.value).toBe("high");
    expect(model.effortName).toBe(effortLabel("high"));
  });

  it("stages cross-harness picks locally and leaves the current session untouched until send", () => {
    const setHarness = vi.spyOn(api, "setThreadHarness").mockResolvedValue(null);
    const setOption = vi.spyOn(api, "setThreadOption").mockResolvedValue(null);
    const onStageHandoff = vi.fn();
    const summary = { harness: "claude", model: "opus", effort: "high" } as Parameters<typeof threadPicker>[0]["summary"];
    const harnesses = [harness(), codex];

    const initial = threadPicker({ threadId: "t1", summary, state: null, harnesses, staged: null, onStageHandoff });
    const gpt = initial.models.find((choice) => choice.harness === "codex" && choice.id === "gpt")!;
    initial.onPickModel(gpt);

    // Codex offers no High, so the handoff leaves the level to it; a level it does offer goes along.
    expect(onStageHandoff).toHaveBeenCalledWith({ harness: "codex", model: "gpt", effort: null });
    threadPicker({ threadId: "t1", summary: { ...summary!, effort: "medium" }, state: null, harnesses, staged: null, onStageHandoff })
      .onPickModel(gpt);
    expect(onStageHandoff).toHaveBeenLastCalledWith({ harness: "codex", model: "gpt", effort: "medium" });
    expect(setHarness).not.toHaveBeenCalled();

    // While staged, the chip shows the target harness and thinking adjustments stay local.
    const stagedPicker = threadPicker({
      threadId: "t1",
      summary,
      state: { modes: [["plan", "Plan"]], mode: "plan", config: [] } as unknown as Parameters<typeof threadPicker>[0]["state"],
      harnesses,
      staged: { harness: "codex", model: "gpt", effort: null },
      onStageHandoff,
    });
    expect(stagedPicker.selected).toEqual({ harness: "codex", model: "gpt" });
    expect(stagedPicker.modelName).toBe("GPT");
    expect(stagedPicker.effortName).toBeNull();
    expect(stagedPicker.mode).toBeNull();
    stagedPicker.thinking!.onPick("medium");
    expect(onStageHandoff).toHaveBeenLastCalledWith({ harness: "codex", model: "gpt", effort: "medium" });
    expect(setOption).not.toHaveBeenCalled();

    // Switching back to the current harness's active model cancels the staged handoff with no RPC.
    const opus = stagedPicker.models.find((choice) => choice.harness === "claude" && choice.id === "opus")!;
    stagedPicker.onPickModel(opus);
    expect(onStageHandoff).toHaveBeenLastCalledWith(null);
    expect(setHarness).not.toHaveBeenCalled();
    expect(setOption).not.toHaveBeenCalled();

    setHarness.mockRestore();
    setOption.mockRestore();
  });
});
