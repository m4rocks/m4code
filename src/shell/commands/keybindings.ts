import { isDesktop } from "@/platform";
import { overlayOpen } from "@/ui/backdrop";

import { commandList, runCommand, type Command } from "./registry";

/**
 * Keybindings for the command registry, on a plain `keydown` listener.
 *
 * `mod` is Command on macOS and Control elsewhere, and only that one: on a Mac Control is the terminal's and the
 * text field's modifier (Ctrl+E, Ctrl+K, Ctrl+B and Ctrl+P are readline and macOS editing keys), so a cross-platform
 * app shortcut must not answer to it. Cross-platform shortcuts are therefore `mod+shift` or `mod+alt` chords — on
 * Windows and Linux, where `mod` is Control, a bare Ctrl+P, Ctrl+E, Ctrl+K, Ctrl+B or Ctrl+W belongs to whatever has
 * the caret, bash included. The terminal's toggle is the one exception: `mod+j`, as in VS Code, which takes Ctrl+J
 * (a second Enter) from bash. Browser-tab chords (`DESKTOP_SHORTCUTS`) are active only in the Electron desktop window
 * when no overlay/dialog is open, and yield to focused terminals on Windows and Linux.
 */

export interface Combo {
  key: string;
  mod: boolean;
  ctrl: boolean;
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
  modelPicker: "mod+shift+m",
  terminal: "mod+j",
  find: "mod+f",
} as const;

let macUserAgent: string | null = null;
let macCached = false;

export function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  // The user agent never changes in a real session, so this resolves once; keyed on it so a changed agent re-resolves.
  const userAgent = navigator.userAgent;
  if (userAgent !== macUserAgent) {
    macUserAgent = userAgent;
    macCached = /Mac|iPhone|iPad/.test(userAgent);
  }
  return macCached;
}

export function parseCombo(combo: string): Combo {
  const parts = combo.toLowerCase().split("+");
  const named = parts.pop() ?? "";
  // A combo spells the space key `space`; an event names it by its character.
  const key = named === "space" ? " " : named;
  return {
    key,
    mod: parts.includes("mod"),
    ctrl: parts.includes("ctrl"),
    shift: parts.includes("shift"),
    alt: parts.includes("alt") || parts.includes("option"),
  };
}

/** Combos are parsed once and reused: a keydown used to re-split and re-scan every registered chord. */
const parsedCombos = new Map<string, Combo>();

function parseComboCached(combo: string): Combo {
  let parsed = parsedCombos.get(combo);
  if (parsed === undefined) {
    parsed = parseCombo(combo);
    parsedCombos.set(combo, parsed);
  }
  return parsed;
}

/** Physical keys that `event.code` and a combo call the same. */
const NAMED_KEY = /^(arrow(up|down|left|right)|escape|enter|tab|backspace|delete|home|end|page(up|down))$/;

const KEY_BY_CODE: Record<string, string> = {
  space: " ",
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

/**
 * The combo key a physical key is, from `event.code` (KeyB, Digit1, ArrowDown). Only the names a shortcut can
 * use are mapped; anything else falls back to `event.key`.
 */
export function keyOfCode(code: string): string | null {
  const name = code.toLowerCase();
  if (NAMED_KEY.test(name)) return name;
  return KEY_BY_CODE[name] ?? /^(?:key([a-z])|(?:digit|numpad)([0-9])|(f[0-9]{1,2}))$/.exec(name)?.slice(1).find(Boolean) ?? null;
}

/**
 * Whether the chord's key is this event's. Shift and Option rewrite `event.key` (Option+B is "∫" on macOS, Shift+1 is
 * "!"), AZERTY rewrites unshifted digits ("&" on Digit1), and non-ASCII layouts like Cyrillic rewrite Latin letters —
 * so those read `event.code`, while Latin letters stay on `event.key` so Dvorak keeps working.
 */
function keyMatches(event: KeyboardEvent, expected: string): boolean {
  const code = keyOfCode(event.code);
  // Shift only capitalizes a Latin letter, and Dvorak/Colemak/AZERTY place letters differently from US `code`:
  // read the typed letter, not the key's physical position.
  if (!event.altKey && /^[a-zA-Z]$/.test(event.key)) return event.key.toLowerCase() === expected;
  if (event.shiftKey || event.altKey || /^[0-9]$/.test(expected)) {
    return code !== null ? code === expected : event.key.toLowerCase() === expected;
  }
  const key = event.key.toLowerCase();
  if (key === expected) return true;
  if (event.key.length === 1 && event.key.charCodeAt(0) > 0x7f && code !== null) return code === expected;
  return false;
}

/** Command is macOS's app modifier and Control everyone else's; neither takes the other's chords. */
function modMatches(event: KeyboardEvent, mod: boolean, ctrl: boolean): boolean {
  if (isMac()) return event.metaKey === mod && event.ctrlKey === ctrl;
  return event.ctrlKey === (mod || ctrl) && !event.metaKey;
}

function matchesParsed(event: KeyboardEvent, parsed: Combo): boolean {
  // Every app chord carries Meta or Control (see the module note); without either, no chord can match.
  if ((parsed.mod || parsed.ctrl) && !event.metaKey && !event.ctrlKey) return false;
  // AltGr on Windows/Linux reports Ctrl+Alt and rewrites event.key to a composed character (e.g. "ń" on KeyN);
  // never hijack character composition as an app shortcut.
  if (
    !isMac() &&
    event.ctrlKey &&
    event.altKey &&
    typeof event.getModifierState === "function" &&
    event.getModifierState("AltGraph") &&
    event.key.length === 1 &&
    event.key.toLowerCase() !== keyOfCode(event.code)
  ) {
    return false;
  }
  if (parsed.shift !== event.shiftKey) return false;
  if (parsed.alt !== event.altKey) return false;
  if (!keyMatches(event, parsed.key)) return false;
  return modMatches(event, parsed.mod, parsed.ctrl);
}

export function matchesCombo(event: KeyboardEvent, combo: string): boolean {
  return matchesParsed(event, parseComboCached(combo));
}

/**
 * The chords a focused shell still lets through to the app: the palette, because a command can only be run from
 * it, and the two toggles that get the keyboard back out of the pane. Everything else is the shell's — bash and
 * readline own Ctrl+P (history), Ctrl+E and Ctrl+K (end and kill the line) and Ctrl+B (back a character), and taking
 * those would make the terminal unusable.
 */
const TERMINAL_CHORDS: readonly Combo[] = [
  APP_SHORTCUTS.palette,
  APP_SHORTCUTS.terminal,
  APP_SHORTCUTS.context,
].map(parseComboCached);
const CONTROL_TAB = parseComboCached("ctrl+tab");
const CONTROL_SHIFT_TAB = parseComboCached("ctrl+shift+tab");

/** Whether a keystroke in a focused terminal belongs to the app rather than to the shell. */
export function appTakesKeyFromTerminal(event: KeyboardEvent): boolean {
  if (!event.metaKey && !event.ctrlKey) return false;
  if (TERMINAL_CHORDS.some((parsed) => matchesParsed(event, parsed))) return true;
  return isDesktop() && (matchesParsed(event, CONTROL_TAB) || matchesParsed(event, CONTROL_SHIFT_TAB));
}

/** Keys whose names are words in a combo but are drawn as symbols. */
const KEY_LABELS: Record<string, string> = {
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  escape: "Esc",
  enter: "↩",
  tab: "Tab",
  " ": "Space",
};

function keyLabel(key: string): string {
  return KEY_LABELS[key] ?? key.toUpperCase();
}

/** `mod+shift+p` as it is drawn in the palette: `⌘⇧P` on macOS, `Ctrl+Shift+P` elsewhere. */
export function formatShortcut(combo: string): string {
  const parsed = parseComboCached(combo);
  if (isMac()) {
    return `${parsed.ctrl ? "⌃" : ""}${parsed.mod ? "⌘" : ""}${parsed.shift ? "⇧" : ""}${parsed.alt ? "⌥" : ""}${keyLabel(parsed.key)}`;
  }
  const parts: string[] = [];
  if (parsed.mod || parsed.ctrl) parts.push("Ctrl");
  if (parsed.shift) parts.push("Shift");
  if (parsed.alt) parts.push("Alt");
  parts.push(keyLabel(parsed.key));
  return parts.join("+");
}

/**
 * Browser-tab chords for the sidebar, active only in the desktop window so a browser tab keeps its own.
 * On Windows and Linux, Monaco claims Ctrl+Shift+[ and ] for folding while focused; Ctrl+Tab / Ctrl+Shift+Tab still cycle.
 */
export const DESKTOP_SHORTCUTS = {
  newSession: "mod+t",
  closeSession: "mod+w",
  reopenClosed: "mod+shift+t",
  nextSession: ["ctrl+tab", "mod+shift+]"] as readonly string[],
  previousSession: ["ctrl+shift+tab", "mod+shift+["] as readonly string[],
} as const;

/** The combos active for a command: its desktop ones only in the desktop window, plus its own. */
export function commandShortcuts(command: Command, desktop = isDesktop()): string[] {
  return [...(desktop ? (command.desktopShortcuts ?? []) : []), ...(command.shortcut ? [command.shortcut] : [])];
}

/** The combo the palette draws for a command: the first desktop one there, else its own. */
export function displayShortcut(command: Command, desktop = isDesktop()): string | undefined {
  return (desktop ? command.desktopShortcuts?.[0] : undefined) ?? command.shortcut;
}

/** Each command's chords parsed once, held by the command itself so unregistering it lets the entry go. */
const commandParsed = new WeakMap<Command, { own: Combo[]; desktop: Combo[] }>();

function parsedFor(command: Command): { own: Combo[]; desktop: Combo[] } {
  let entry = commandParsed.get(command);
  if (entry === undefined) {
    entry = {
      own: command.shortcut ? [parseComboCached(command.shortcut)] : [],
      desktop: (command.desktopShortcuts ?? []).map(parseComboCached),
    };
    commandParsed.set(command, entry);
  }
  return entry;
}

/** The command a keystroke asks for, or undefined when no registered shortcut matches it. */
export function matchingCommand(event: KeyboardEvent): Command | undefined {
  if (event.repeat) return undefined;
  // No registered shortcut works without Meta or Control, so a plain keystroke (typing included) costs two reads.
  if (!event.metaKey && !event.ctrlKey) return undefined;
  const desktop = isDesktop() && !overlayOpen();
  return commandList().find((command) => {
    const parsed = parsedFor(command);
    const hit =
      parsed.own.some((combo) => matchesParsed(event, combo)) ||
      (desktop && parsed.desktop.some((combo) => matchesParsed(event, combo)));
    return hit && (command.when?.() ?? true);
  });
}

/**
 * One listener for the whole app; returns its uninstaller.
 */
export function installKeybindings(): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (!event.metaKey && !event.ctrlKey) return;
    const command = matchingCommand(event);
    if (command === undefined) return;
    event.preventDefault();
    runCommand(command.id);
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
}