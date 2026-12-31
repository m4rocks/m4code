import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { registerCommand } from "./registry";
import {
  APP_SHORTCUTS,
  DESKTOP_SHORTCUTS,
  appTakesKeyFromTerminal,
  commandShortcuts,
  displayShortcut,
  formatShortcut,
  installKeybindings,
  isMac,
  keyOfCode,
  matchesCombo,
  parseCombo,
} from "./keybindings";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";

function onPlatform(userAgent: string): void {
  Object.defineProperty(navigator, "userAgent", { value: userAgent, configurable: true });
}

function key(init: KeyboardEventInit): KeyboardEvent {
  // Cancelable, like a real keydown: the app calls `preventDefault` on the chords it takes.
  return new KeyboardEvent("keydown", { cancelable: true, ...init });
}

beforeEach(() => {
  onPlatform(LINUX);
});

afterEach(() => {
  onPlatform(LINUX);
});

describe("mod is one modifier", () => {
  it("is Control on Windows and Linux", () => {
    onPlatform(LINUX);
    expect(isMac()).toBe(false);
    expect(matchesCombo(key({ key: "p", code: "KeyP", ctrlKey: true, shiftKey: true }), "mod+shift+p")).toBe(true);
    // Super belongs to the window manager, not to the app.
    expect(matchesCombo(key({ key: "p", code: "KeyP", metaKey: true, shiftKey: true }), "mod+shift+p")).toBe(false);
  });

  it("is Command on macOS", () => {
    onPlatform(MAC);
    expect(isMac()).toBe(true);
    expect(matchesCombo(key({ key: "p", code: "KeyP", metaKey: true, shiftKey: true }), "mod+shift+p")).toBe(true);
  });

  it("leaves Control alone on macOS, so Ctrl+E stays the text field's", () => {
    onPlatform(MAC);
    expect(matchesCombo(key({ key: "e", code: "KeyE", ctrlKey: true, shiftKey: true }), "mod+shift+e")).toBe(false);
    expect(matchesCombo(key({ key: "e", code: "KeyE", metaKey: true, shiftKey: true }), "mod+shift+e")).toBe(true);
  });

  it("does not fire a mod shortcut from an unmodified key", () => {
    onPlatform(LINUX);
    expect(matchesCombo(key({ key: "p", code: "KeyP" }), "mod+p")).toBe(false);
    expect(matchesCombo(key({ key: "p", code: "KeyP", ctrlKey: true }), "mod+p")).toBe(true);
  });

  it("names the space key by its character, as events do", () => {
    onPlatform(MAC);
    expect(matchesCombo(key({ key: " ", code: "Space", metaKey: true }), "mod+space")).toBe(true);
    expect(formatShortcut("mod+space")).toBe("⌘Space");
  });

  it("requires the shift the combo asked for", () => {
    onPlatform(LINUX);
    expect(matchesCombo(key({ key: "p", code: "KeyP", ctrlKey: true }), "mod+shift+p")).toBe(false);
    expect(matchesCombo(key({ key: "p", code: "KeyP", ctrlKey: true, shiftKey: true }), "mod+p")).toBe(false);
  });
});

describe("keys with Option held", () => {
  it("reads the physical key, because Option rewrites event.key", () => {
    onPlatform(MAC);
    // Option+B types "∫" on a US Mac keyboard.
    expect(
      matchesCombo(key({ key: "∫", code: "KeyB", metaKey: true, altKey: true }), APP_SHORTCUTS.context),
    ).toBe(true);
  });

  it("reads the physical key for arrows and digits too", () => {
    expect(
      matchesCombo(key({ key: "ArrowDown", code: "ArrowDown", ctrlKey: true, altKey: true }), "mod+alt+arrowdown"),
    ).toBe(true);
    expect(matchesCombo(key({ key: "!", code: "Digit1", ctrlKey: true, shiftKey: true }), "mod+shift+1")).toBe(true);
  });

  it("ignores AltGr character composition on Windows/Linux", () => {
    onPlatform(LINUX);
    const altGr = key({ key: "ń", code: "KeyN", ctrlKey: true, altKey: true });
    Object.defineProperty(altGr, "getModifierState", { value: (mod: string) => mod === "AltGraph" });
    expect(matchesCombo(altGr, "mod+alt+n")).toBe(false);
  });
});

describe("the keys a focused shell keeps", () => {
  it("lets the palette and the two toggles through", () => {
    onPlatform(LINUX);
    expect(appTakesKeyFromTerminal(key({ key: "p", code: "KeyP", ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(appTakesKeyFromTerminal(key({ key: "j", code: "KeyJ", ctrlKey: true }))).toBe(true);
    expect(appTakesKeyFromTerminal(key({ key: "b", code: "KeyB", ctrlKey: true, altKey: true }))).toBe(true);
  });

  it("hands every readline key to bash", () => {
    onPlatform(LINUX);
    const readline = ["p", "e", "k", "b", "w", "a", "u"];
    for (const letter of readline) {
      const event = key({ key: letter, code: `Key${letter.toUpperCase()}`, ctrlKey: true });
      expect(appTakesKeyFromTerminal(event), `Ctrl+${letter.toUpperCase()}`).toBe(false);
    }
  });

  it("hands a Mac's Control chords to the terminal", () => {
    onPlatform(MAC);
    // Command chords are the app's; Control chords are still the shell's.
    expect(appTakesKeyFromTerminal(key({ key: "j", code: "KeyJ", ctrlKey: true }))).toBe(false);
    expect(appTakesKeyFromTerminal(key({ key: "j", code: "KeyJ", metaKey: true }))).toBe(true);
  });
});

describe("combo and key names", () => {
  it("spells the combos the client registers", () => {
    expect(parseCombo("mod+j")).toEqual({ key: "j", mod: true, ctrl: false, shift: false, alt: false });
    expect(parseCombo("mod+shift+p")).toEqual({ key: "p", mod: true, ctrl: false, shift: true, alt: false });
    expect(parseCombo("mod+alt+b")).toEqual({ key: "b", mod: true, ctrl: false, shift: false, alt: true });
    expect(parseCombo("mod+alt+arrowdown")).toEqual({ key: "arrowdown", mod: true, ctrl: false, shift: false, alt: true });
    expect(parseCombo("mod+,")).toEqual({ key: ",", mod: true, ctrl: false, shift: false, alt: false });
    expect(parseCombo("ctrl+tab")).toEqual({ key: "tab", mod: false, ctrl: true, shift: false, alt: false });
    expect(parseCombo("ctrl+shift+tab")).toEqual({ key: "tab", mod: false, ctrl: true, shift: true, alt: false });
  });

  it("names typed keys by their code", () => {
    expect(keyOfCode("KeyJ")).toBe("j");
    expect(keyOfCode("Digit1")).toBe("1");
    expect(keyOfCode("Comma")).toBe(",");
    expect(keyOfCode("!")).toBeNull();
    expect(keyOfCode("jj")).toBeNull();
  });

  it("names special keys by their code", () => {
    expect(keyOfCode("ArrowDown")).toBe("arrowdown");
    expect(keyOfCode("Enter")).toBe("enter");
    for (const n of [8, 9, 10, 11, 12]) expect(keyOfCode(`F${n}`)).toBe(`f${n}`);
    expect(keyOfCode("")).toBeNull();
    expect(keyOfCode("SomeKey")).toBeNull();
  });
});

describe("formatShortcut", () => {
  it("draws the chord the way the platform writes it", () => {
    onPlatform(MAC);
    expect(formatShortcut(APP_SHORTCUTS.palette)).toBe("⌘⇧P");
    expect(formatShortcut("mod+alt+arrowdown")).toBe("⌘⌥↓");
    onPlatform(LINUX);
    expect(formatShortcut(APP_SHORTCUTS.palette)).toBe("Ctrl+Shift+P");
    expect(formatShortcut("mod+alt+arrowdown")).toBe("Ctrl+Alt+↓");
  });

  it("draws ctrl chords on both platforms", () => {
    onPlatform(MAC);
    expect(formatShortcut("ctrl+tab")).toBe("⌃Tab");
    expect(formatShortcut("ctrl+shift+tab")).toBe("⌃⇧Tab");
    onPlatform(LINUX);
    expect(formatShortcut("ctrl+tab")).toBe("Ctrl+Tab");
    expect(formatShortcut("ctrl+shift+tab")).toBe("Ctrl+Shift+Tab");
  });
});

describe("browser-tab chords", () => {
  it("matches ctrl+tab and ctrl+shift+tab on Linux", () => {
    onPlatform(LINUX);
    expect(matchesCombo(key({ key: "Tab", code: "Tab", ctrlKey: true }), "ctrl+tab")).toBe(true);
    expect(matchesCombo(key({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }), "ctrl+shift+tab")).toBe(true);
    expect(matchesCombo(key({ key: "Tab", code: "Tab", ctrlKey: true }), "ctrl+shift+tab")).toBe(false);
    expect(matchesCombo(key({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }), "ctrl+tab")).toBe(false);
  });

  it("matches ctrl+tab and ctrl+shift+tab on macOS", () => {
    onPlatform(MAC);
    expect(matchesCombo(key({ key: "Tab", code: "Tab", ctrlKey: true }), "ctrl+tab")).toBe(true);
    expect(matchesCombo(key({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }), "ctrl+shift+tab")).toBe(true);
    // Command+Tab is the OS's, not the app's.
    expect(matchesCombo(key({ key: "Tab", code: "Tab", metaKey: true }), "ctrl+tab")).toBe(false);
  });

  it("matches mod+shift+[ and mod+shift+]", () => {
    onPlatform(LINUX);
    expect(matchesCombo(key({ key: "{", code: "BracketLeft", ctrlKey: true, shiftKey: true }), "mod+shift+[")).toBe(true);
    expect(matchesCombo(key({ key: "}", code: "BracketRight", ctrlKey: true, shiftKey: true }), "mod+shift+]")).toBe(true);
    onPlatform(MAC);
    expect(matchesCombo(key({ key: "{", code: "BracketLeft", metaKey: true, shiftKey: true }), "mod+shift+[")).toBe(true);
    expect(matchesCombo(key({ key: "}", code: "BracketRight", metaKey: true, shiftKey: true }), "mod+shift+]")).toBe(true);
  });

  it("matches mod+1 through mod+9", () => {
    onPlatform(LINUX);
    for (let n = 1; n <= 9; n++) {
      expect(matchesCombo(key({ key: String(n), code: `Digit${n}`, ctrlKey: true }), `mod+${n}`)).toBe(true);
    }
    onPlatform(MAC);
    for (let n = 1; n <= 9; n++) {
      expect(matchesCombo(key({ key: String(n), code: `Digit${n}`, metaKey: true }), `mod+${n}`)).toBe(true);
    }
  });
});

describe("desktop shortcuts", () => {
  const command = {
    id: "test.next",
    title: "Next",
    shortcut: "mod+alt+u",
    desktopShortcuts: ["ctrl+tab", "mod+shift+]"] as readonly string[],
    run: () => {},
  };

  it("are active only in the desktop window", () => {
    // No `m4code` on window: a browser tab.
    expect(commandShortcuts(command, false)).toEqual(["mod+alt+u"]);
    expect(commandShortcuts(command, true)).toEqual(["ctrl+tab", "mod+shift+]", "mod+alt+u"]);
  });

  it("detects the desktop window from window.m4code", () => {
    expect(commandShortcuts(command)).toEqual(["mod+alt+u"]);
    Object.defineProperty(window, "m4code", { value: {}, configurable: true });
    expect(commandShortcuts(command)).toEqual(["ctrl+tab", "mod+shift+]", "mod+alt+u"]);
    delete (window as unknown as Record<string, unknown>)["m4code"];
    expect(commandShortcuts(command)).toEqual(["mod+alt+u"]);
  });

  it("shows the first desktop shortcut in the palette on desktop, else the command's own", () => {
    expect(displayShortcut(command, false)).toBe("mod+alt+u");
    expect(displayShortcut(command, true)).toBe("ctrl+tab");
    expect(displayShortcut({ id: "x", title: "X", shortcut: "mod+k", run: () => {} }, true)).toBe("mod+k");
    expect(displayShortcut({ id: "x", title: "X", run: () => {} }, true)).toBeUndefined();
  });

  it("spells the desktop chords", () => {
    expect(DESKTOP_SHORTCUTS.newSession).toBe("mod+t");
    expect(DESKTOP_SHORTCUTS.closeSession).toBe("mod+w");
    expect(DESKTOP_SHORTCUTS.reopenClosed).toBe("mod+shift+t");
    expect(DESKTOP_SHORTCUTS.nextSession).toEqual(["ctrl+tab", "mod+shift+]"]);
    expect(DESKTOP_SHORTCUTS.previousSession).toEqual(["ctrl+shift+tab", "mod+shift+["]);
  });
});

describe("installKeybindings", () => {
  it("runs the command a chord asks for, once per press", () => {
    onPlatform(LINUX);
    const run = vi.fn();
    const off = registerCommand({ id: "test.palette", title: "Palette", shortcut: "mod+shift+p", run });
    const uninstall = installKeybindings();

    const press = key({ key: "p", code: "KeyP", ctrlKey: true, shiftKey: true });
    window.dispatchEvent(press);
    expect(run).toHaveBeenCalledTimes(1);
    expect(press.defaultPrevented).toBe(true);

    window.dispatchEvent(key({ key: "p", code: "KeyP", ctrlKey: true, shiftKey: true, repeat: true }));
    expect(run).toHaveBeenCalledTimes(1);

    uninstall();
    off();
    window.dispatchEvent(key({ key: "p", code: "KeyP", ctrlKey: true, shiftKey: true }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("leaves a chord no command claims alone", () => {
    onPlatform(LINUX);
    const uninstall = installKeybindings();
    const press = key({ key: "e", code: "KeyE", ctrlKey: true });
    window.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
    uninstall();
  });

  it("blocks desktop shortcuts while a dialog overlay is open", () => {
    onPlatform(LINUX);
    Object.defineProperty(window, "m4code", { value: {}, configurable: true });
    const run = vi.fn();
    const off = registerCommand({ id: "test.desktop", title: "Desktop", desktopShortcuts: ["mod+t"], run });
    const uninstall = installKeybindings();

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    try {
      const blocked = key({ key: "t", code: "KeyT", ctrlKey: true });
      window.dispatchEvent(blocked);
      expect(run).not.toHaveBeenCalled();
      expect(blocked.defaultPrevented).toBe(false);
    } finally {
      dialog.remove();
      uninstall();
      off();
      delete (window as unknown as Record<string, unknown>)["m4code"];
    }
  });
});

describe("keyboard layouts and terminal desktop chords", () => {
  it("matches AZERTY digits and Cyrillic letters by physical code while keeping Dvorak Latin letters on event.key", () => {
    onPlatform(MAC);
    expect(matchesCombo(key({ key: "&", code: "Digit1", metaKey: true }), "mod+1")).toBe(true);
    onPlatform(LINUX);
    expect(matchesCombo(key({ key: "е", code: "KeyT", ctrlKey: true }), "mod+t")).toBe(true);
    expect(matchesCombo(key({ key: "t", code: "KeyK", ctrlKey: true }), "mod+t")).toBe(true);
  });

  it("keeps shifted Latin letters on event.key for Dvorak, Colemak and AZERTY", () => {
    onPlatform(MAC);
    expect(matchesCombo(key({ key: "P", code: "KeyL", metaKey: true, shiftKey: true }), "mod+shift+p")).toBe(true);
    onPlatform(LINUX);
    expect(matchesCombo(key({ key: "P", code: "KeyL", ctrlKey: true, shiftKey: true }), "mod+shift+p")).toBe(true);
  });

  it("lets Ctrl+Tab and Ctrl+Shift+Tab through from a focused terminal on desktop only", () => {
    onPlatform(MAC);
    expect(appTakesKeyFromTerminal(key({ key: "Tab", code: "Tab", ctrlKey: true }))).toBe(false);
    Object.defineProperty(window, "m4code", { value: {}, configurable: true });
    try {
      expect(appTakesKeyFromTerminal(key({ key: "Tab", code: "Tab", ctrlKey: true }))).toBe(true);
      expect(appTakesKeyFromTerminal(key({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }))).toBe(true);
    } finally {
      delete (window as unknown as Record<string, unknown>)["m4code"];
    }
  });
});
