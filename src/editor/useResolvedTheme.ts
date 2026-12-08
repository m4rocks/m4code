import { useEffect, useState } from "react";

import { resolveThemeMode } from "./editor.logic";

const DARK_QUERY = "(prefers-color-scheme: dark)";

function currentMode(): "dark" | "light" {
  return resolveThemeMode(document.documentElement.dataset.theme, window.matchMedia(DARK_QUERY).matches);
}

/**
 * The theme the window is actually drawn in: `data-theme` when it names one, the system otherwise. Monaco and the
 * diff renderer cannot read Tailwind classes, so they get the answer here and re-read it when either side changes.
 */
export function useResolvedTheme(): "dark" | "light" {
  const [mode, setMode] = useState(currentMode);

  useEffect(() => {
    const media = window.matchMedia(DARK_QUERY);
    const update = () => setMode(currentMode());
    update();
    media.addEventListener("change", update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => {
      media.removeEventListener("change", update);
      observer.disconnect();
    };
  }, []);

  return mode;
}
