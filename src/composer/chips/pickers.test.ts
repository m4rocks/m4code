import { describe, expect, it, vi } from "vite-plus/test";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Project } from "@/protocol/Project";
import { initialNewSession, type NewSessionDraft } from "../controls.logic";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { newSessionPicker, threadPicker } from "./pickers";

const info: HarnessInfo = {
  harness: "claude", name: "Claude", enabled: true, problem: null,
  models: [
    { id: "large", name: "Large", efforts: ["low", "medium", "high", "max"] },
    { id: "small", name: "Small", efforts: ["low", "medium", "high"] },
    { id: "plain", name: "Plain", efforts: [] },
  ],
  efforts: ["low", "medium", "high", "xhigh", "max"],
  permissions: ["auto"], capabilities: [], steering: "active",
  steeringInterruptsTools: false, steeringAcceptsAttachments: true, commands: [],
};
const draft: NewSessionDraft = {
  projectId: null, harness: "claude", model: "large", effort: "max", permission: "auto",
  worktree: false, worktreeName: null, worktreeBase: "main",
};

it("names a model the live session does not list by the catalog", () => {
  const state = { config: [{ id: "model", category: "model", name: "Model", current: "small", choices: [["small", "Small"]] }] } as unknown as ThreadState;
  const name = (model: string) => threadPicker({
    threadId: "t", summary: { harness: "claude", model, effort: null } as ThreadSummary, state, harnesses: [info], staged: null, onStageHandoff: vi.fn(),
  }).modelName;
  expect([name("small"), name("large"), name("gone")]).toEqual(["Small", "Large", "gone"]);
});

describe("model effort availability", () => {
  it("does not invent presets while the model catalog has no effort metadata", () => {
    const picker = newSessionPicker({
      value: { ...draft, model: "unknown", effort: null }, onChange: vi.fn(),
      harnesses: [{ ...info, models: [{ id: "unknown", name: "Unknown" }] }],
      defaults: { effort: null, permission: null },
    });
    expect(picker.thinking?.choices).toEqual([]);
  });

  it("updates choices and replaces unsupported effort on the same harness", () => {
    const onChange = vi.fn();
    const make = (value: NewSessionDraft) => newSessionPicker({ value, onChange, harnesses: [info], defaults: { effort: "max", permission: "auto" } });
    const picker = make(draft);
    expect(picker.thinking?.choices.map((choice) => choice.value)).toEqual(["low", "medium", "high", "max"]);
    picker.onPickModel(picker.models[1]!);
    expect(onChange).toHaveBeenLastCalledWith({ harness: "claude", model: "small", effort: "medium", permission: "auto" });
    const small = make({ ...draft, ...onChange.mock.calls[0]![0] });
    expect(small.thinking?.choices.map((choice) => choice.value)).toEqual(["low", "medium", "high"]);
    small.onPickModel(small.models[2]!);
    expect(onChange).toHaveBeenLastCalledWith({ harness: "claude", model: "plain", effort: null, permission: "auto" });
    expect(make({ ...draft, model: "plain", effort: null }).thinking?.choices).toEqual([]);
  });
  it("keeps supported effort when switching models", () => {
    const onChange = vi.fn();
    const picker = newSessionPicker({ value: { ...draft, effort: "high" }, onChange, harnesses: [info], defaults: { effort: null, permission: null } });
    picker.onPickModel(picker.models[1]!);
    expect(onChange.mock.calls[0]![0].effort).toBe("high");
  });
});

describe("initialNewSession", () => {
  const projects: Project[] = [{ id: "p1", name: "One", path: "/work/one", branch: null, remote: null, trusted: true, addedAt: 1 }];
  const make = (harnesses: HarnessInfo[], defaults: { harness?: unknown; model?: unknown } = {}) =>
    initialNewSession({
      projects,
      threads: [],
      harnesses,
      harness: defaults.harness ?? null,
      model: defaults.model ?? null,
      permission: null,
    });

  it("prefers a signed-in agent as the new session's default", () => {
    const signedOutCodex: HarnessInfo = { ...info, harness: "codex", name: "Codex", signedOut: true };
    expect(make([signedOutCodex, info]).harness).toBe("claude");
    expect(make([info, signedOutCodex]).harness).toBe("claude");
  });

  it("falls back to a signed-out agent when every agent is signed out", () => {
    expect(make([{ ...info, signedOut: true }]).harness).toBe("claude");
    // Signed out since before its models could be listed.
    expect(make([{ ...info, signedOut: true, models: [] }]).harness).toBe("claude");
  });

  it("starts on the Settings default agent when it can run and is signed in", () => {
    const vibe: HarnessInfo = { ...info, harness: "vibe", name: "Vibe" };
    expect(make([info, vibe], { harness: "vibe" }).harness).toBe("vibe");
    expect(make([vibe, info], { harness: "vibe" }).harness).toBe("vibe");
  });

  it("ignores a Settings default agent that is signed out", () => {
    const signedOutVibe: HarnessInfo = { ...info, harness: "vibe", name: "Vibe", signedOut: true };
    expect(make([info, signedOutVibe], { harness: "vibe" }).harness).toBe("claude");
  });

  it("starts on the Settings default model when the agent offers it", () => {
    expect(make([info], { model: "small" }).model).toBe("small");
  });

  it("names no model when the Settings default is Agent default", () => {
    expect(make([info], { model: null }).model).toBeNull();
  });

  it("falls back to the agent's first model when the Settings default model is not offered", () => {
    expect(make([info], { model: "gone" }).model).toBe("large");
    // A model another agent offers does not count.
    const vibe: HarnessInfo = { ...info, harness: "vibe", name: "Vibe", models: [{ id: "flash", name: "Flash", efforts: [] }] };
    expect(make([info, vibe], { harness: "vibe", model: "small" }).model).toBe("flash");
  });
});
