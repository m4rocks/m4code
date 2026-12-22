import { getPlatform } from "@/platform";

import { commandList, runCommand, subscribeCommands, type Command } from "./registry";

/**
 * Keybindings for the command registry, on a plain `keydown` listener.
 *
 * `mod` is Command on macOS and Control elsewhere, and only that one: on a Mac Control is the terminal's and the
 * text field's modifier (Ctrl+E, Ctrl+K, Ctrl+B and Ctrl+P are readline and macOS editing keys), so an app
 * shortcut must not answer to it. Shortcuts are therefore `mod+shift` or `mod+alt` chords — on Windows and Linux,
 * where `mod` is Control, a bare Ctrl+P, Ctrl+E, Ctrl+K, Ctrl+B or Ctrl+W belongs to whatever has the caret, bash
 * included. The terminal's toggle is the one exception: `mod+j`, as in VS Code, which takes Ctrl+J (a second Enter)
 * from bash.
 */

export interface Combo {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

/** The app's own chords, in one place because the terminal has to know them: see `appTakesKeyFromTerminal`. */
export const APP_SHORTCUTS = {
  palette: "mod+shift+p",
  newSession: "mod+alt+n",
  nextWaiting: "mod+alt+u",
  sessions: "mod+shift+b",
  context: "mod+alt+b",
  editor: "mod+shift+e",
  terminal: "mod+j",
  find: "mod+f",
} as const;

export function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad/.test(navigator.userAgent);
}

export function parseCombo(combo: string): Combo {
  const parts = combo.toLowerCase().split("+");
  const named = parts.pop() ?? "";
  // A combo spells the space key `space`; an event names it by its character.
  const key = named === "space" ? " " : named;
  return {
    key,
    mod: parts.includes("mod"),
    shift: parts.includes("shift"),
    alt: parts.includes("alt") || parts.includes("option"),
  };
}

/**
 * The combo key a physical key is, from `event.code` (KeyB, Digit1, ArrowDown). Only the names a shortcut can
 * use are mapped; anything else falls back to `event.key`.
 */
const KEY_BY_CODE: Record<string, string> = {
  arrowup: "arrowup",
  arrowdown: "arrowdown",
  arrowleft: "arrowleft",
  arrowright: "arrowright",
  escape: "escape",
  enter: "enter",
  tab: "tab",
  space: " ",
  backspace: "backspace",
  delete: "delete",
  home: "home",
  end: "end",
  pageup: "pageup",
  pagedown: "pagedown",
  comma: ",",
  period: ".",
  slash: "/",
  backslash: "\\",
  semicolon: ";",
  quote: "'",
  bracketleft: "[",
  bracketright: "]",
  minus: "-",
  equal: "=",
  backquote: "`",
};

export function keyOfCode(code: string): string | null {
  if (code === "") return null;
  const named = KEY_BY_CODE[code.toLowerCase()];
  if (named !== undefined) return named;
  const letter = /^key([a-z])$/i.exec(code);
  if (letter !== null) return letter[1].toLowerCase();
  const digit = /^(?:digit|numpad)([0-9])$/i.exec(code);
  if (digit !== null) return digit[1];
  const fn = /^f([0-9]{1,2})$/i.exec(code);
  if (fn !== null) return `f${fn[1]}`;
  return null;
}

/**
 * Whether the chord's key is this event's. Shift and Option rewrite `event.key` — Option+B is "∫" on macOS,
 * Shift+1 is "!" — so with either held only `event.code` can still name the key the shortcut asked for.
 */
function keyMatches(event: KeyboardEvent, expected: string): boolean {
  if (!event.shiftKey && !event.altKey) return event.key.toLowerCase() === expected;
  const code = keyOfCode(event.code);
  return code !== null ? code === expected : event.key.toLowerCase() === expected;
}

/** Command is macOS's app modifier and Control everyone else's; neither takes the other's chords. */
function modMatches(event: KeyboardEvent, mod: boolean): boolean {
  if (isMac()) return event.metaKey === mod && !event.ctrlKey;
  return event.ctrlKey === mod && !event.metaKey;
}

export function matchesCombo(event: KeyboardEvent, combo: string): boolean {
  const parsed = parseCombo(combo);
  if (parsed.shift !== event.shiftKey) return false;
  if (parsed.alt !== event.altKey) return false;
  if (!keyMatches(event, parsed.key)) return false;
  return modMatches(event, parsed.mod);
}

/**
 * The chords a focused shell still lets through to the app: the palette, because a command can only be run from
 * it, and the two toggles that get the keyboard back out of the pane. Everything else is the shell's — bash and
 * readline own Ctrl+P (history), Ctrl+E and Ctrl+K (end and kill the line) and Ctrl+B (back a character), and taking
 * those would make the terminal unusable.
 */
const TERMINAL_CHORDS: readonly string[] = [
  APP_SHORTCUTS.palette,
  APP_SHORTCUTS.terminal,
  APP_SHORTCUTS.context,
];

/** Whether a keystroke in a focused terminal belongs to the app rather than to the shell. */
export function appTakesKeyFromTerminal(event: KeyboardEvent): boolean {
  return TERMINAL_CHORDS.some((combo) => matchesCombo(event, combo));
}

/** Keys whose names are words in a combo but are drawn as symbols. */
const KEY_LABELS: Record<string, string> = {
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  escape: "Esc",
  enter: "↩",
  " ": "Space",
};

function keyLabel(key: string): string {
  return KEY_LABELS[key] ?? key.toUpperCase();
}

/** `mod+shift+p` as it is drawn in the palette: `⌘⇧P` on macOS, `Ctrl+Shift+P` elsewhere. */
export function formatShortcut(combo: string): string {
  const parsed = parseCombo(combo);
  if (isMac()) {
    return `${parsed.mod ? "⌘" : ""}${parsed.shift ? "⇧" : ""}${parsed.alt ? "⌥" : ""}${keyLabel(parsed.key)}`;
  }
  const parts: string[] = [];
  if (parsed.mod) parts.push("Ctrl");
  if (parsed.shift) parts.push("Shift");
  if (parsed.alt) parts.push("Alt");
  parts.push(keyLabel(parsed.key));
  return parts.join("+");
}

/** The command a keystroke asks for, or undefined when no registered shortcut matches it. */
export function matchingCommand(event: KeyboardEvent): Command | undefined {
  if (event.repeat) return undefined;
  return commandList().find(
    (command) =>
      command.shortcut !== undefined && matchesCombo(event, command.shortcut) && (command.when?.() ?? true),
  );
}

/**
 * A combo as the native shell spells it back (`mod+shift+p`): the registry's own strings, canonicalised so
 * the shell's lookup and this file's can never drift apart in ordering. Null for a chord with no `mod`,
 * which the shell never intercepts (every app chord carries one).
 */
function nativeCombo(combo: string): string | null {
  const parsed = parseCombo(combo);
  if (!parsed.mod) return null;
  const parts = ["mod"];
  if (parsed.shift) parts.push("shift");
  if (parsed.alt) parts.push("alt");
  parts.push(parsed.key);
  return parts.join("+");
}

/**
 * One listener for the whole app; returns its uninstaller.
 *
 * On the desktop (macOS today, the shell that registers shortcuts), the unconditional `mod` chords are also
 * handed to the native shell, which intercepts them before the webview and replays them here as keydowns:
 * WKWebView consumes some as text key equivalents (Cmd+J is justify to Cocoa) and no keydown ever reaches
 * this listener from an editable surface. Chords with a `when` stay page-level only, because swallowing
 * them natively would eat their fallthrough — Cmd+W must still close the window when no editor has focus,
 * Cmd+F must still reach the editor's own find. In a browser there is no shell to register with, and the
 * page listener is all there is.
 */
export function installKeybindings(): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const command = matchingCommand(event);
    if (command === undefined) return;
    event.preventDefault();
    runCommand(command.id);
  };
  window.addEventListener("keydown", handler);

  let disposed = false;
  let offRegistry: (() => void) | undefined;
  let offNative: (() => void) | undefined;
  void getPlatform()
    .then((platform) => {
      if (disposed || (platform.registerShortcuts === null && platform.onNativeShortcut === null)) return;
      const sync = () => {
        const combos = commandList().flatMap((command) => {
          if (command.shortcut === undefined || command.when !== undefined) return [];
          const combo = nativeCombo(command.shortcut);
          return combo === null ? [] : [combo];
        });
        void platform.registerShortcuts?.(combos).catch(() => undefined);
      };
      sync();
      offRegistry = subscribeCommands(sync);
      offNative = platform.onNativeShortcut?.((key) => {
        window.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true }));
      });
    })
    .catch(() => undefined);

  return () => {
    disposed = true;
    window.removeEventListener("keydown", handler);
    offRegistry?.();
    offNative?.();
  };
}
