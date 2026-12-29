import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import type { HarnessInfo } from "@/protocol/HarnessInfo";
import { useAppStore } from "@/runtime/store";

import { ModelPicker, modelCatalog, sliderKeyTarget, snapSliderIndex, type PickerModel } from "./ModelPicker";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ settings: null });
});

describe("ModelPicker thinking slider", () => {
  it("keeps the slider visible and disabled when the selected model has no effort options", () => {
    const onPick = vi.fn();
    const picker: PickerModel = {
      models: [{ harness: "codex", harnessName: "Codex", id: "plain", name: "Plain" }],
      selected: { harness: "codex", model: "plain" },
      modelName: "Plain", effortName: null, onPickModel: vi.fn(),
      thinking: { id: "thinking", label: "Thinking", value: "", choices: [], onPick },
    };
    render(<ModelPicker picker={picker} />);
    fireEvent.click(screen.getByRole("button", { name: "Model: Plain" }));
    const slider = screen.getByRole("slider");
    expect(slider.closest("[data-slot=slider]")?.hasAttribute("data-disabled")).toBe(true);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onPick).not.toHaveBeenCalled();
  });

  it("positions interior step labels on the slider stops and picks a step when clicked", () => {
    const onPick = vi.fn();
    const picker: PickerModel = {
      models: [{ harness: "codex", harnessName: "Codex", id: "gpt-5.4", name: "GPT-5.4" }],
      selected: { harness: "codex", model: "gpt-5.4" },
      modelName: "GPT-5.4",
      effortName: "Medium",
      onPickModel: vi.fn(),
      thinking: {
        id: "thinking",
        label: "Thinking",
        value: "medium",
        choices: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
          { value: "xhigh", label: "Extra high" },
        ],
        onPick,
      },
    };

    render(<ModelPicker picker={picker} />);
    fireEvent.click(screen.getByRole("button", { name: /Model: GPT-5\.4/ }));

    const low = screen.getByRole("button", { name: "Low" });
    const medium = screen.getByRole("button", { name: "Medium" });
    const high = screen.getByRole("button", { name: "High" });
    const xhigh = screen.getByRole("button", { name: "Extra high" });

    expect(low.style.left).toBe("0px");
    expect(xhigh.style.right).toBe("0px");
    expect(medium.style.left).toMatch(/^calc\(33\.33\d*% \+ 3\.333px\)$/);
    expect(high.style.left).toMatch(/^calc\(66\.66\d*% - 3\.333px\)$/);

    fireEvent.click(high);
    expect(onPick).toHaveBeenCalledWith("high");
  });

  it("keeps the effort slider editable and steps it with the arrow keys", () => {
    const onPick = vi.fn();
    const picker: PickerModel = {
      models: [{ harness: "claude", harnessName: "Claude Code", id: "opus", name: "Opus 5.5" }],
      selected: { harness: "claude", model: "opus" },
      modelName: "Opus 5.5", effortName: "Medium", onPickModel: vi.fn(),
      thinking: {
        id: "thinking", label: "Thinking", value: "medium", onPick,
        choices: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }],
      },
    };
    render(<ModelPicker picker={picker} />);
    fireEvent.click(screen.getByRole("button", { name: /Model: Opus 5\.5/ }));
    expect(screen.getByRole("slider").closest("[data-slot=slider]")?.hasAttribute("data-disabled")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "High" }));
    expect(onPick).toHaveBeenCalledWith("high");
    fireEvent.keyDown(screen.getByLabelText("Search models"), { key: "ArrowLeft" });
    expect(onPick).toHaveBeenCalledWith("low");
  });

  it("steps the effort with the keys on the slider itself", () => {
    const onPick = vi.fn();
    const picker: PickerModel = {
      models: [{ harness: "claude", harnessName: "Claude Code", id: "opus", name: "Opus 5.5" }],
      selected: { harness: "claude", model: "opus" },
      modelName: "Opus 5.5", effortName: "Medium", onPickModel: vi.fn(),
      thinking: {
        id: "thinking", label: "Thinking", value: "medium", onPick,
        choices: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
          { value: "xhigh", label: "Extra high" },
        ],
      },
    };
    render(<ModelPicker picker={picker} />);
    fireEvent.click(screen.getByRole("button", { name: /Model: Opus 5\.5/ }));
    const slider = screen.getByRole("slider");
    // The mock onPick never changes the value, so every key steps from the committed medium.
    expect(fireEvent.keyDown(slider, { key: "ArrowRight" })).toBe(false);
    expect(onPick).toHaveBeenLastCalledWith("high");
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(onPick).toHaveBeenLastCalledWith("low");
    fireEvent.keyDown(slider, { key: "ArrowUp" });
    expect(onPick).toHaveBeenLastCalledWith("high");
    fireEvent.keyDown(slider, { key: "ArrowDown" });
    expect(onPick).toHaveBeenLastCalledWith("low");
    fireEvent.keyDown(slider, { key: "End" });
    expect(onPick).toHaveBeenLastCalledWith("xhigh");
    fireEvent.keyDown(slider, { key: "Home" });
    expect(onPick).toHaveBeenLastCalledWith("low");
    fireEvent.keyDown(slider, { key: "PageUp" });
    expect(onPick).toHaveBeenLastCalledWith("xhigh");
    fireEvent.keyDown(slider, { key: "PageDown" });
    expect(onPick).toHaveBeenLastCalledWith("low");
    fireEvent.keyDown(slider, { key: "ArrowRight", shiftKey: true });
    expect(onPick).toHaveBeenLastCalledWith("xhigh");
    expect(onPick).toHaveBeenCalledTimes(9);
    // A key the slider ignores is not prevented and picks nothing.
    expect(fireEvent.keyDown(slider, { key: "Enter" })).toBe(true);
    expect(onPick).toHaveBeenCalledTimes(9);
  });

  it("glides only after a discrete change, never when the picker opens", () => {
    const onPick = vi.fn();
    const picker: PickerModel = {
      models: [{ harness: "claude", harnessName: "Claude Code", id: "opus", name: "Opus 5.5" }],
      selected: { harness: "claude", model: "opus" },
      modelName: "Opus 5.5", effortName: "Medium", onPickModel: vi.fn(),
      thinking: {
        id: "thinking", label: "Thinking", value: "medium", onPick,
        choices: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
        ],
      },
    };
    render(<ModelPicker picker={picker} />);
    fireEvent.click(screen.getByRole("button", { name: /Model: Opus 5\.5/ }));
    const root = screen.getByRole("slider").closest("[data-slot=slider]");
    expect(root?.className).not.toContain("transition-[left]");
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
    expect(root?.className).toContain("transition-[left]");
    expect(root?.className).toContain("transition-[left,right]");
    fireEvent.click(screen.getByRole("button", { name: "Low" }));
    expect(onPick).toHaveBeenCalledWith("low");
    expect(root?.className).toContain("transition-[left]");
  });

  it("never glides when the picker reopens after being disabled mid-session", () => {
    const onPick = vi.fn();
    const picker: PickerModel = {
      models: [{ harness: "claude", harnessName: "Claude Code", id: "opus", name: "Opus 5.5" }],
      selected: { harness: "claude", model: "opus" },
      modelName: "Opus 5.5", effortName: "Medium", onPickModel: vi.fn(),
      thinking: {
        id: "thinking", label: "Thinking", value: "medium", onPick,
        choices: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
        ],
      },
    };
    const { rerender } = render(<ModelPicker picker={picker} />);
    fireEvent.click(screen.getByRole("button", { name: /Model: Opus 5\.5/ }));
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
    expect(screen.getByRole("slider").closest("[data-slot=slider]")?.className).toContain("transition-[left]");

    // Being disabled closes the popover without an open-change event; re-enabling reopens it on its own.
    rerender(<ModelPicker picker={picker} disabled />);
    rerender(<ModelPicker picker={picker} />);
    expect(screen.getByRole("slider").closest("[data-slot=slider]")?.className).not.toContain("transition-[left]");
  });
});

describe("sliderKeyTarget", () => {
  it("steps the arrows by one checkpoint, held at the ends", () => {
    expect(sliderKeyTarget("ArrowRight", false, 1, 3)).toBe(2);
    expect(sliderKeyTarget("ArrowLeft", false, 1, 3)).toBe(0);
    expect(sliderKeyTarget("ArrowUp", false, 1, 3)).toBe(2);
    expect(sliderKeyTarget("ArrowDown", false, 1, 3)).toBe(0);
    expect(sliderKeyTarget("ArrowLeft", false, 0, 3)).toBe(0);
    expect(sliderKeyTarget("ArrowRight", false, 3, 3)).toBe(3);
  });

  it("jumps Home and End to the ends", () => {
    expect(sliderKeyTarget("Home", false, 2, 3)).toBe(0);
    expect(sliderKeyTarget("End", false, 0, 3)).toBe(3);
  });

  it("steps ten for page keys and shift arrows, held at the ends", () => {
    expect(sliderKeyTarget("PageUp", false, 1, 3)).toBe(3);
    expect(sliderKeyTarget("PageDown", false, 2, 3)).toBe(0);
    expect(sliderKeyTarget("ArrowRight", true, 1, 3)).toBe(3);
    expect(sliderKeyTarget("ArrowLeft", true, 2, 3)).toBe(0);
    expect(sliderKeyTarget("PageUp", false, 0, 20)).toBe(10);
  });

  it("ignores keys the slider does not handle", () => {
    expect(sliderKeyTarget("Enter", false, 1, 3)).toBeNull();
    expect(sliderKeyTarget("a", false, 1, 3)).toBeNull();
    expect(sliderKeyTarget("ArrowRight", false, 0, -1)).toBeNull();
  });
});

describe("snapSliderIndex", () => {
  it("rounds to the nearest checkpoint, held at the ends", () => {
    expect(snapSliderIndex(1.4, 3)).toBe(1);
    expect(snapSliderIndex(1.5, 3)).toBe(2);
    expect(snapSliderIndex(2.6, 3)).toBe(3);
    expect(snapSliderIndex(-0.4, 3)).toBe(0);
    expect(snapSliderIndex(3.4, 3)).toBe(3);
    expect(snapSliderIndex(2, 3)).toBe(2);
  });
});

describe("ModelPicker favorites", () => {
  const models: PickerModel["models"] = [
    { harness: "claude", harnessName: "Claude Code", id: "sonnet", name: "Claude Sonnet" },
    { harness: "codex", harnessName: "Codex", id: "gpt-5.4", name: "GPT-5.4" },
    { harness: "codex", harnessName: "Codex", id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
  ];

  function makePicker(onPickModel = vi.fn()): PickerModel {
    return {
      models,
      selected: { harness: "claude", model: "sonnet" },
      modelName: "Claude Sonnet",
      effortName: null,
      onPickModel,
      thinking: null,
    };
  }

  it("keeps ordinary model picks and default picks open", () => {
    const onPickModel = vi.fn();
    const onDefault = vi.fn();
    render(<ModelPicker picker={{ ...makePicker(onPickModel), defaultOption: { label: "Harness default", selected: false, onPick: onDefault } }} />);
    fireEvent.click(screen.getByRole("button", { name: /Model: Claude Sonnet/ }));
    fireEvent.click(screen.getByRole("option", { name: "GPT-5.4" }));
    expect(onPickModel).toHaveBeenCalledWith(models[1]);
    expect(screen.getByPlaceholderText("Search models")).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "Harness default" }));
    expect(onDefault).toHaveBeenCalledOnce();
    expect(screen.getByPlaceholderText("Search models")).toBeTruthy();
  });

  it("toggles a favorite without selecting the model or closing the popover", () => {
    const onPickModel = vi.fn();
    const onToggleFavorite = vi.fn();
    render(<ModelPicker picker={makePicker(onPickModel)} favorites={[]} onToggleFavorite={onToggleFavorite} />);

    fireEvent.click(screen.getByRole("button", { name: /Model: Claude Sonnet/ }));
    expect(screen.queryByText("Favorites")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Add GPT-5.4 to favorites" }));

    expect(onToggleFavorite).toHaveBeenCalledWith("codex:gpt-5.4");
    expect(onPickModel).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("Search models")).toBeTruthy();
  });

  it("shows favorited models at the top in favorite order, skips unavailable ones, and picks from Favorites", () => {
    const onPickModel = vi.fn();
    const onToggleFavorite = vi.fn();
    render(
      <ModelPicker
        picker={makePicker(onPickModel)}
        favorites={["codex:gpt-5.4-mini", "antigravity:missing", "claude:sonnet"]}
        onToggleFavorite={onToggleFavorite}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Model: Claude Sonnet/ }));

    expect(screen.getByText("Favorites")).toBeTruthy();
    const options = screen.getAllByRole("option");
    expect(options[0].textContent).toContain("GPT-5.4 Mini");
    expect(options[1].textContent).toContain("Claude Sonnet");

    fireEvent.click(options[0]);
    expect(onPickModel).toHaveBeenCalledWith(models[2]);
    expect(screen.getByPlaceholderText("Search models")).toBeTruthy();
  });

  it("draws a default option that names a model with that model's harness logo and name", () => {
    render(
      <ModelPicker
        picker={{
          ...makePicker(),
          defaultOption: {
            label: "Settings default",
            selected: true,
            model: { harness: "claude", name: "Claude Sonnet" },
            onPick: vi.fn(),
          },
        }}
        favorites={[]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Model: Claude Sonnet/ }));

    const option = screen.getAllByRole("option")[0];
    expect(option.textContent).toContain("Settings default");
    expect(option.textContent).toContain("Claude Sonnet");
    expect(within(option).getByLabelText("Claude Code")).toBeTruthy();
  });

  it("reads persisted favorites from store settings by default", () => {
    useAppStore.setState({ settings: { client: { favoriteModels: ["codex:gpt-5.4"] } } });
    render(<ModelPicker picker={makePicker()} />);

    fireEvent.click(screen.getByRole("button", { name: /Model: Claude Sonnet/ }));
    expect(screen.getByText("Favorites")).toBeTruthy();
    const removeButtons = screen.getAllByRole("button", { name: "Remove GPT-5.4 from favorites" });
    expect(removeButtons).toHaveLength(2);
  });
});

describe("ModelPicker while an agent is checking or its last check failed", () => {
  const info = (rest: Partial<HarnessInfo> = {}): HarnessInfo => ({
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
    ...rest,
  });
  const picker = (models: ReturnType<typeof modelCatalog>, onPickModel = vi.fn()): PickerModel => ({
    models,
    selected: { harness: "claude", model: "opus" },
    modelName: "Opus",
    effortName: null,
    onPickModel,
    thinking: null,
  });

  it("keeps the known models selectable and says the agent is checking", () => {
    const choices = modelCatalog([
      info({ models: [{ id: "opus", name: "Opus" }], checking: true, modelsError: null }),
    ]);
    expect(choices).toEqual([
      { harness: "claude", harnessName: "Claude Code", id: "opus", name: "Opus", checking: true, modelsError: null },
    ]);
    const onPick = vi.fn();
    render(<ModelPicker picker={picker(choices, onPick)} />);
    fireEvent.click(screen.getByRole("button", { name: "Model: Opus" }));
    expect(screen.getByText("checking…")).toBeDefined();
    fireEvent.click(screen.getByRole("option", { name: /Opus/ }));
    expect(onPick).toHaveBeenCalledWith(choices[0]);
  });

  it("keeps the known models selectable when the last check failed and marks them last known", () => {
    const reason = "codex-acp didn't answer within 60 seconds";
    const choices = modelCatalog([
      info({ models: [{ id: "opus", name: "Opus" }], checking: false, modelsError: reason }),
    ]);
    expect(choices[0]).toMatchObject({ id: "opus", checking: false, modelsError: reason });
    const onPick = vi.fn();
    render(<ModelPicker picker={picker(choices, onPick)} />);
    fireEvent.click(screen.getByRole("button", { name: "Model: Opus" }));
    const stale = screen.getByText("last known");
    expect(stale.getAttribute("title")).toBe(reason);
    fireEvent.click(screen.getByRole("option", { name: /Opus/ }));
    expect(onPick).toHaveBeenCalledWith(choices[0]);
  });

  it("leaves out an agent that cannot run", () => {
    expect(modelCatalog([info({ problem: "Claude Code is not installed." })])).toEqual([]);
  });

  it("shows the chosen model group's usage beside the agent", () => {
    const resetsAt = Date.now() + 60 * 60_000;
    const group = (id: string, label: string, usedPct: number) => ({
      harness: "antigravity" as const, id, label, usedPct, resetsAt, windowDurationMins: 300, checkedAt: Date.now(), pace: { kind: "unknown" as const },
    });
    render(
      <ModelPicker
        picker={{
          models: [{ harness: "antigravity", harnessName: "Antigravity", id: "gemini-pro", name: "Gemini Pro" }],
          usage: [group("claude-and-gpt-models-five_hour", "Claude and GPT models 5-hour", 10), group("gemini-models-five_hour", "Gemini Models 5-hour", 40)],
          shownUsage: [group("gemini-models-five_hour", "Gemini Models 5-hour", 40)],
          selected: { harness: "antigravity", model: "gemini-pro" },
          modelName: "Gemini Pro",
          effortName: null,
          onPickModel: vi.fn(),
          thinking: null,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Model: Gemini Pro" }));
    expect(screen.getByText("40% used")).toBeDefined();
    expect(screen.queryByText("10% used")).toBeNull();
  });

  describe("signed out", () => {
    it("says Signed out in the group heading where the usage would show, and keeps the models pickable", () => {
      const choices = modelCatalog([info({ signedOut: true, models: [{ id: "opus", name: "Opus" }] })]);
      const onPick = vi.fn();
      render(<ModelPicker picker={picker(choices, onPick)} />);
      fireEvent.click(screen.getByRole("button", { name: "Model: Opus" }));
      expect(screen.getByText("Signed out")).toBeDefined();
      fireEvent.click(screen.getByRole("option", { name: /Opus/ }));
      expect(onPick).toHaveBeenCalledWith(choices[0]);
    });
  });
});
