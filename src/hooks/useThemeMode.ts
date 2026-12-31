import { useSyncExternalStore } from "react";

export type ThemeMode = "light" | "dark";

const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * The theme the window is actually painting with. `data-theme` may say `system`, so this resolves the media
 * query too; highlighting and diff colors follow it instead of guessing from CSS variables.
 *
 * A single shared observer and media listener serve every mounted code block, diff, and editor tab.
 */

let darkMedia: MediaQueryList | null = null;

function darkMediaQuery(): MediaQueryList {
  if (darkMedia === null) darkMedia = window.matchMedia(DARK_QUERY);
  return darkMedia;
}

function read(): ThemeMode {
  const declared = document.documentElement.dataset.theme;
  if (declared === "dark") return "dark";
  if (declared === "light") return "light";
  return darkMediaQuery().matches ? "dark" : "light";
}

const listeners = new Set<() => void>();
let detach: (() => void) | null = null;

function notify(): void {
  for (const listener of listeners) listener();
}

function attach(): void {
  if (detach !== null) return;
  const media = darkMediaQuery();
  media.addEventListener("change", notify);
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
  detach = () => {
    media.removeEventListener("change", notify);
    observer.disconnect();
    detach = null;
  };
}

/** Calls `onChange` whenever the painted theme may have changed: the setting, or the system behind it. */
export function subscribeTheme(onChange: () => void): () => void {
  if (listeners.size === 0) attach();
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) detach?.();
  };
}

export function useThemeMode(): ThemeMode {
  return useSyncExternalStore(subscribeTheme, read, () => "dark");
}
