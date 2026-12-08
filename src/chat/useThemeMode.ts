import { useSyncExternalStore } from "react";

export type ThemeMode = "light" | "dark";

const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * The theme the window is actually painting with. `data-theme` may say `system`, so this resolves the media
 * query too; highlighting and diff colors follow it instead of guessing from CSS variables.
 */

function read(): ThemeMode {
  const declared = document.documentElement.dataset.theme;
  if (declared === "dark") return "dark";
  if (declared === "light") return "light";
  return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(DARK_QUERY);
  media.addEventListener("change", onChange);
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => {
    media.removeEventListener("change", onChange);
    observer.disconnect();
  };
}

export function useThemeMode(): ThemeMode {
  return useSyncExternalStore(subscribe, read, () => "dark");
}
