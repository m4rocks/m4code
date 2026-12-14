import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
    expect(medium.style.left).toMatch(/^calc\(33\.33\d*% \+ 2\.667px\)$/);
    expect(high.style.left).toMatch(/^calc\(66\.66\d*% - 2\.667px\)$/);

    fireEvent.click(high);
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
