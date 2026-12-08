import { commandList, runCommand } from "./commands";

/**
 * Keybindings for the command registry, on a plain `keydown` listener. `mod` is Command on macOS and Control
 * elsewhere (both are accepted, so a browser tab feels native on either side).
 */

export interface Combo {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

export function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad/.test(navigator.userAgent);
}

export function parseCombo(combo: string): Combo {
  const parts = combo.toLowerCase().split("+");
  const key = parts.pop() ?? "";
  return {
    key,
    mod: parts.includes("mod"),
    shift: parts.includes("shift"),
    alt: parts.includes("alt") || parts.includes("option"),
  };
}

export function matchesCombo(event: KeyboardEvent, combo: string): boolean {
  const parsed = parseCombo(combo);
  const key = event.key.toLowerCase();
  if (key !== parsed.key) return false;
  if (parsed.shift !== event.shiftKey) return false;
  if (parsed.alt !== event.altKey) return false;
  if (parsed.mod) return event.metaKey || event.ctrlKey;
  return !event.metaKey && !event.ctrlKey;
}

/** Keys whose names are words in a combo but are drawn as symbols. */
const KEY_LABELS: Record<string, string> = {
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  escape: "Esc",
  enter: "↩",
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

/** One listener for the whole app; returns its uninstaller. */
export function installKeybindings(): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat) return;
    for (const command of commandList()) {
      if (!command.shortcut) continue;
      if (!matchesCombo(event, command.shortcut)) continue;
      event.preventDefault();
      runCommand(command.id);
      return;
    }
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
}
