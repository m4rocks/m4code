import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { TerminalKeys, withCtrl } from "./TerminalKeys";

afterEach(cleanup);

describe("withCtrl", () => {
  it.each([
    ["c", "\u0003"],
    ["C", "\u0003"],
    ["[", "\u001b"],
    ["\\", "\u001c"],
    [" ", "\u0000"],
    // Nothing to hold Ctrl with: a digit, a paste, a cursor key.
    ["1", "1"],
    ["cd", "cd"],
    ["\u001b[A", "\u001b[A"],
  ])("types %j as %j", (text, expected) => expect(withCtrl(text)).toBe(expected));
});

describe("TerminalKeys", () => {
  it("sends each key and keeps the terminal focused", () => {
    const onText = vi.fn();
    const onCursor = vi.fn();
    const onCtrl = vi.fn();
    render(<TerminalKeys ctrl={false} onCtrl={onCtrl} onText={onText} onCursor={onCursor} />);
    for (const name of ["Escape", "Tab", "Pipe", "Left", "Right", "Control"]) fireEvent.click(screen.getByRole("button", { name }));
    expect(onText.mock.calls.flat()).toEqual(["\u001b", "\t", "|"]);
    expect(onCursor.mock.calls.flat()).toEqual(["D", "C"]);
    expect(onCtrl).toHaveBeenCalledWith(true);
    // A mouse down left alone would move the focus, and so close the keyboard.
    expect(fireEvent.mouseDown(screen.getByRole("button", { name: "Tab" }))).toBe(false);
  });
});
