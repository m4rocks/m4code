import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { useAppStore } from "@/runtime/store";

import { ModelPicker, type PickerModel } from "./ModelPicker";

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

  it("locks the effort while Auto effort is on, until Auto is switched off", () => {
    const onPick = vi.fn();
    const onAuto = vi.fn();
    const picker: PickerModel = {
      models: [{ harness: "claude", harnessName: "Claude Code", id: "opus", name: "Opus 5.5" }],
      selected: { harness: "claude", model: "opus" },
      modelName: "Opus 5.5", effortName: "Medium", onPickModel: vi.fn(),
      thinking: {
        id: "thinking", label: "Thinking", value: "medium", onPick,
        choices: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }],
      },
    };
    const { rerender } = render(<ModelPicker picker={picker} autoEffort={{ on: true, onChange: onAuto }} />);
    fireEvent.click(screen.getByRole("button", { name: /Model: Opus 5\.5/ }));
    expect(screen.getByRole("slider").closest("[data-slot=slider]")?.hasAttribute("data-disabled")).toBe(true);
    expect(screen.getByText("Set by Auto")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "High" }));
    fireEvent.keyDown(screen.getByLabelText("Search models"), { key: "ArrowRight" });
    expect(onPick).not.toHaveBeenCalled();
    expect(onAuto).not.toHaveBeenCalled();

    rerender(<ModelPicker picker={picker} autoEffort={{ on: false, onChange: onAuto }} />);
    fireEvent.click(screen.getByRole("button", { name: "High" }));
    expect(onPick).toHaveBeenCalledWith("high");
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
