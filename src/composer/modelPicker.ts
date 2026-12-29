import { useSelection } from "@/runtime/selection";
import { APP_SHORTCUTS } from "@/shell/commands/keybindings";
import { registerCommands } from "@/shell/commands/registry";

import { NEW_SESSION_DRAFT } from "./composerDraft";

/**
 * The composer's model picker answers to an app shortcut even when the keyboard is not in its box. Each mounted
 * composer registers how to open its picker; the shortcut fills the composer the user is typing in, or the main one.
 */

const openers = new Map<string, () => void>();

export function registerModelPickerOpener(key: string, open: () => void): () => void {
  openers.set(key, open);
  return () => {
    if (openers.get(key) === open) openers.delete(key);
  };
}

function targetOpener(): (() => void) | undefined {
  const active = document.activeElement;
  const holder = typeof Element !== "undefined" && active instanceof Element ? active.closest("[data-composer-key]") : null;
  const focusedKey = holder?.getAttribute("data-composer-key");
  if (focusedKey !== undefined && focusedKey !== null) return openers.get(focusedKey);
  const mainKey = useSelection.getState().threadId ?? NEW_SESSION_DRAFT;
  return openers.get(mainKey) ?? openers.values().next().value;
}

export function openModelPicker(): void {
  targetOpener()?.();
}

registerCommands([
  {
    id: "composer.modelPicker",
    title: "Open model picker",
    group: "Sessions",
    shortcut: APP_SHORTCUTS.modelPicker,
    run: openModelPicker,
  },
]);
