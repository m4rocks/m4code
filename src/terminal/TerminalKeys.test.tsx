import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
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

  it("applies twice no further than once", () => {
    for (const text of ["c", "[", " ", "1", "\u0003", "\u001b[H"]) {
      expect(withCtrl(withCtrl(text))).toBe(withCtrl(text));
    }
  });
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

  it("opens and closes the extra keys behind the chevron", () => {
    render(<TerminalKeys ctrl={false} onCtrl={vi.fn()} onText={vi.fn()} onCursor={vi.fn()} />);
    const chevron = screen.getByRole("button", { name: "More terminal keys" });
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Ctrl+C" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Home" })).toBeNull();

    fireEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Ctrl+C" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ctrl lock" })).toBeTruthy();

    fireEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Ctrl+C" })).toBeNull();
  });

  it("sends the exact control bytes and escape sequences of the second row", () => {
    const onText = vi.fn();
    render(<TerminalKeys ctrl={false} onCtrl={vi.fn()} onText={onText} onCursor={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "More terminal keys" }));
    for (const name of ["Ctrl+C", "Ctrl+D", "Ctrl+Z", "Ctrl+L", "Ctrl+R", "Ctrl+W", "Ctrl+U"]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }
    for (const name of ["Home", "End", "PgUp", "PgDn"]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }
    expect(onText.mock.calls.flat()).toEqual([
      "\u0003", "\u0004", "\u001a", "\u000c", "\u0012", "\u0017", "\u0015",
      "\u001b[H", "\u001b[F", "\u001b[5~", "\u001b[6~",
    ]);
  });
});

/**
 * Mimics `TerminalSurface`'s contract: Ctrl holds until the next key typed, which types with Ctrl held and clears
 * the hold. Soft keys land on the terminal div beside the rows, as they do on the xterm textarea.
 */
function Surface({ sent }: { sent: string[] }) {
  const [ctrl, setCtrl] = useState(false);
  const type = (text: string) => {
    sent.push(ctrl ? withCtrl(text) : text);
    if (ctrl) setCtrl(false);
  };
  return (
    <div>
      <div data-testid="terminal" onKeyDown={(event) => type(event.key)} />
      <TerminalKeys ctrl={ctrl} onCtrl={setCtrl} onText={type} onCursor={() => {}} />
    </div>
  );
}

describe("TerminalKeys Ctrl lock", () => {
  it("keeps the one-shot Ctrl when the lock is off", () => {
    const sent: string[] = [];
    render(<Surface sent={sent} />);
    fireEvent.click(screen.getByRole("button", { name: "Control" }));
    const terminal = screen.getByTestId("terminal");
    fireEvent.keyDown(terminal, { key: "c" });
    fireEvent.keyDown(terminal, { key: "d" });
    expect(sent).toEqual(["\u0003", "d"]);
  });

  it("holds Ctrl across soft keys while the lock is on, without re-tapping Ctrl", () => {
    const sent: string[] = [];
    render(<Surface sent={sent} />);
    fireEvent.click(screen.getByRole("button", { name: "More terminal keys" }));
    fireEvent.click(screen.getByRole("button", { name: "Ctrl lock" }));
    expect(screen.getByRole("button", { name: "Control" }).getAttribute("aria-pressed")).toBe("true");

    const terminal = screen.getByTestId("terminal");
    fireEvent.keyDown(terminal, { key: "x" });
    fireEvent.keyDown(terminal, { key: "s" });
    expect(sent).toEqual(["\u0018", "\u0013"]);
  });

  it("re-engages the hold its own keys clear while the lock is on", () => {
    const sent: string[] = [];
    render(<Surface sent={sent} />);
    fireEvent.click(screen.getByRole("button", { name: "More terminal keys" }));
    fireEvent.click(screen.getByRole("button", { name: "Ctrl lock" }));
    fireEvent.click(screen.getByRole("button", { name: "Escape" }));
    fireEvent.keyDown(screen.getByTestId("terminal"), { key: "c" });
    expect(sent).toEqual(["\u001b", "\u0003"]);
  });

  it("drops the lock from the lock key or the Ctrl key", () => {
    const sent: string[] = [];
    render(<Surface sent={sent} />);
    fireEvent.click(screen.getByRole("button", { name: "More terminal keys" }));
    const lock = screen.getByRole("button", { name: "Ctrl lock" });

    fireEvent.click(lock);
    expect(lock.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(lock);
    expect(lock.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(lock);
    fireEvent.click(screen.getByRole("button", { name: "Control" }));
    expect(lock.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Control" }).getAttribute("aria-pressed")).toBe("false");

    // With the lock off, soft keys type plain again.
    fireEvent.keyDown(screen.getByTestId("terminal"), { key: "c" });
    expect(sent).toEqual(["c"]);
  });

  it("re-engages only for keystrokes inside its own surface", () => {
    const onCtrl = vi.fn();
    render(
      <div>
        <div data-testid="outside" />
        <div>
          <div data-testid="inside" />
          <TerminalKeys ctrl={false} onCtrl={onCtrl} onText={vi.fn()} onCursor={vi.fn()} />
        </div>
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "More terminal keys" }));
    fireEvent.click(screen.getByRole("button", { name: "Ctrl lock" }));
    onCtrl.mockClear();

    fireEvent.keyDown(screen.getByTestId("outside"), { key: "c" });
    expect(onCtrl).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByTestId("inside"), { key: "c" });
    expect(onCtrl).toHaveBeenCalledWith(true);
    // A paste or IME commit types with no keydown: the input event re-engages the hold too.
    onCtrl.mockClear();
    fireEvent.input(screen.getByTestId("inside"));
    expect(onCtrl).toHaveBeenCalledWith(true);
  });
});
