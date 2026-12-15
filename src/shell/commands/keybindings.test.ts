import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const platformMock = vi.hoisted(() => ({
  registerShortcuts: vi.fn(async (_combos: string[]) => {}),
  handler:
    null as ((key: { key: string; code: string; metaKey: boolean; shiftKey: boolean; altKey: boolean }) => void) | null,
}));

vi.mock("@/platform", () => ({
  getPlatform: async () => ({
    registerShortcuts: platformMock.registerShortcuts,
    onNativeShortcut: (
      handler: (key: { key: string; code: string; metaKey: boolean; shiftKey: boolean; altKey: boolean }) => void,
    ) => {
      platformMock.handler = handler;
      return () => {
        platformMock.handler = null;
      };
    },
  }),
}));

import { registerCommand } from "./registry";
import {
  APP_SHORTCUTS,
  appTakesKeyFromTerminal,
  formatShortcut,
  installKeybindings,
  isMac,
  matchesCombo,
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

describe("formatShortcut", () => {
  it("draws the chord the way the platform writes it", () => {
    onPlatform(MAC);
    expect(formatShortcut(APP_SHORTCUTS.palette)).toBe("⌘⇧P");
    expect(formatShortcut("mod+alt+arrowdown")).toBe("⌘⌥↓");
    onPlatform(LINUX);
    expect(formatShortcut(APP_SHORTCUTS.palette)).toBe("Ctrl+Shift+P");
    expect(formatShortcut("mod+alt+arrowdown")).toBe("Ctrl+Alt+↓");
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
});

describe("native shortcut delivery", () => {
  beforeEach(() => {
    platformMock.registerShortcuts.mockClear();
    platformMock.handler = null;
  });

  it("registers unconditional mod chords with the shell and keeps gated ones page-level", async () => {
    onPlatform(MAC);
    const offNative = registerCommand({ id: "test.native", title: "Native", shortcut: "mod+shift+p", run: vi.fn() });
    const offGated = registerCommand({
      id: "test.gated",
      title: "Gated",
      shortcut: "mod+f",
      when: () => true,
      run: vi.fn(),
    });
    const offSpace = registerCommand({ id: "test.space", title: "Space", shortcut: "mod+space", run: vi.fn() });
    const uninstall = installKeybindings();

    await vi.waitFor(() => expect(platformMock.registerShortcuts).toHaveBeenCalled());
    const combos = platformMock.registerShortcuts.mock.calls.at(-1)?.[0] as string[];
    expect(combos).toContain("mod+shift+p");
    expect(combos).toContain("mod+ ");
    expect(combos).not.toContain("mod+f");

    uninstall();
    offNative();
    offGated();
    offSpace();
  });

  it("replays a natively intercepted shortcut through the command listener", async () => {
    onPlatform(MAC);
    const run = vi.fn();
    const off = registerCommand({ id: "test.native-j", title: "Native J", shortcut: "mod+j", run });
    const uninstall = installKeybindings();

    await vi.waitFor(() => expect(platformMock.handler).not.toBeNull());
    platformMock.handler?.({ key: "j", code: "KeyJ", metaKey: true, shiftKey: false, altKey: false });
    expect(run).toHaveBeenCalledTimes(1);

    uninstall();
    off();
  });
});
