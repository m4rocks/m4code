import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import "@/ui/theme.css";

import { ModelPicker, type PickerModel } from "./ModelPicker";

// Synthetic pointer events have no active pointer behind them, so the capture calls are stubbed for these tests only;
// the drag itself runs against real layout, which is what these tests exist for.
const capture = {
  set: Element.prototype.setPointerCapture,
  release: Element.prototype.releasePointerCapture,
  has: Element.prototype.hasPointerCapture,
};

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.hasPointerCapture = () => true;
});

afterAll(() => {
  Element.prototype.setPointerCapture = capture.set;
  Element.prototype.releasePointerCapture = capture.release;
  Element.prototype.hasPointerCapture = capture.has;
});

afterEach(() => {
  cleanup();
});

function makePicker(onPick: (value: string) => void): PickerModel {
  return {
    models: [{ harness: "claude", harnessName: "Claude Code", id: "opus", name: "Opus 5.5" }],
    selected: { harness: "claude", model: "opus" },
    modelName: "Opus 5.5",
    effortName: "Medium",
    onPickModel: vi.fn(),
    thinking: {
      id: "thinking",
      label: "Thinking",
      value: "medium",
      onPick,
      choices: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra high" },
      ],
    },
  };
}

function openPicker(onPick: (value: string) => void) {
  render(<ModelPicker picker={makePicker(onPick)} />);
  fireEvent.click(screen.getByRole("button", { name: /Model: Opus 5\.5/ }));
  const thumb = screen.getByRole("slider");
  const root = thumb.closest("[data-slot=slider]") as HTMLElement;
  // The clientX a pointer event needs to land at `fraction` of the track, read fresh for each event.
  const at = (fraction: number) => {
    const rect = root.getBoundingClientRect();
    return rect.left + fraction * rect.width;
  };
  return { thumb, root, at };
}

describe("ModelPicker effort slider drag", () => {
  it("follows the pointer between checkpoints and snaps to the nearest one on release", () => {
    const onPick = vi.fn();
    const { thumb, root, at } = openPicker(onPick);

    // Press a quarter of the way along the track (value 0.75 of 0..3): the thumb jumps there, picking nothing.
    fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: at(0.25) });
    expect(onPick).not.toHaveBeenCalled();
    let now = Number(thumb.getAttribute("aria-valuenow"));
    expect(now).toBeGreaterThan(0.7);
    expect(now).toBeLessThan(0.8);

    // Drag to 60% (value 1.8): the thumb rests between checkpoints, still picking nothing.
    fireEvent.pointerMove(root, { pointerId: 1, clientX: at(0.6) });
    expect(onPick).not.toHaveBeenCalled();
    now = Number(thumb.getAttribute("aria-valuenow"));
    expect(now).toBeGreaterThan(1.7);
    expect(now).toBeLessThan(1.9);

    // Release: exactly one pick, of the nearest checkpoint (1.8 snaps to 2, "high").
    fireEvent.pointerUp(root, { pointerId: 1, clientX: at(0.6) });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith("high");
  });

  it("abandons a drag the pointer cancels, picking nothing", () => {
    const onPick = vi.fn();
    const { thumb, root, at } = openPicker(onPick);

    fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: at(0.8) });
    fireEvent.pointerMove(root, { pointerId: 1, clientX: at(0.9) });
    expect(onPick).not.toHaveBeenCalled();
    expect(Number(thumb.getAttribute("aria-valuenow"))).toBeGreaterThan(2.5);

    fireEvent.pointerCancel(root, { pointerId: 1 });
    expect(onPick).not.toHaveBeenCalled();
    // The thumb returns to the committed level, medium (index 1).
    expect(Number(thumb.getAttribute("aria-valuenow"))).toBe(1);
  });

  it("steps exactly once when a key is pressed mid-drag, and the held pointer no longer drags", () => {
    const onPick = vi.fn();
    const { thumb, root, at } = openPicker(onPick);

    // Drag to 60% (value 1.8, snapping to 2 = "high"), then press ArrowRight before releasing.
    fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: at(0.6) });
    fireEvent.keyDown(thumb, { key: "ArrowRight" });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith("xhigh");

    // The key press ended the drag: moving the still-held pointer must not move the thumb or pick again.
    fireEvent.pointerMove(root, { pointerId: 1, clientX: at(0.9) });
    expect(Number(thumb.getAttribute("aria-valuenow"))).toBe(1);
    fireEvent.pointerUp(root, { pointerId: 1, clientX: at(0.9) });
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it("ignores a second pointer lifting mid-drag", () => {
    const onPick = vi.fn();
    const { root, at } = openPicker(onPick);

    fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: at(0.6) });
    fireEvent.pointerUp(root, { pointerId: 2, clientX: at(0.1) });
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.pointerUp(root, { pointerId: 1, clientX: at(0.6) });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith("high");
  });

  it("never glides while dragging, and glides again for discrete changes", () => {
    const onPick = vi.fn();
    const { thumb, root, at } = openPicker(onPick);

    expect(root.className).not.toContain("transition-[left]");
    fireEvent.keyDown(thumb, { key: "ArrowRight" });
    expect(root.className).toContain("transition-[left]");

    fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: at(0.5) });
    expect(root.className).not.toContain("transition-[left]");
    fireEvent.pointerMove(root, { pointerId: 1, clientX: at(0.7) });
    expect(root.className).not.toContain("transition-[left]");

    // The snap on release is a discrete change, so it glides.
    fireEvent.pointerUp(root, { pointerId: 1, clientX: at(0.7) });
    expect(root.className).toContain("transition-[left]");
  });
});
