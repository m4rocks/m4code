import { useCallback, useSyncExternalStore } from "react";

/** Below this width the sidebars turn into sheets. */
export const NARROW_QUERY = "(max-width: 767px)";

/** Small screens or touch pointers, matching the `--touch-target` rule in `theme.css`. */
export const TOUCH_QUERY = "(max-width: 767px), (pointer: coarse)";

/** A phone held sideways: wide but short, and touch-first, so vertical room is the scarce one. */
export const PHONE_LANDSCAPE_QUERY = "(orientation: landscape) and (max-height: 500px) and (pointer: coarse)";

/** Follows a media query in state, so a phone-sized window re-lays out on rotate. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((notify: () => void) => {
    const media = window.matchMedia(query);
    media.addEventListener("change", notify);
    return () => media.removeEventListener("change", notify);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}

export function useNarrow(): boolean {
  return useMediaQuery(NARROW_QUERY);
}

export function usePhoneLandscape(): boolean {
  return useMediaQuery(PHONE_LANDSCAPE_QUERY);
}

function onResize(notify: () => void): () => void {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
}

/** Whether `window.innerWidth >= minWidth`, rendering only when that changes rather than on every pixel of a resize. */
export function useWindowMinWidth(minWidth: number): boolean {
  return useSyncExternalStore(onResize, () => window.innerWidth >= minWidth);
}
