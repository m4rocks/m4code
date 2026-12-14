import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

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
