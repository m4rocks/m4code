import { useCallback, useSyncExternalStore } from "react";

/** Below this width the sidebars turn into sheets. */
export const NARROW_QUERY = "(max-width: 767px)";

/** Small screens or touch pointers, matching the `--touch-target` rule in `theme.css`. */
export const TOUCH_QUERY = "(max-width: 767px), (pointer: coarse)";

interface MediaEntry {
  mql: MediaQueryList;
  listeners: Set<() => void>;
  onChange: () => void;
}

/** One `MediaQueryList` and one change listener per query, shared by every caller; dropped when the last leaves. */
const mediaEntries = new Map<string, MediaEntry>();

function mediaEntry(query: string): MediaEntry {
  let entry = mediaEntries.get(query);
  if (entry === undefined) {
    const listeners = new Set<() => void>();
    entry = {
      mql: window.matchMedia(query),
      listeners,
      onChange: () => {
        for (const listener of listeners) listener();
      },
    };
    mediaEntries.set(query, entry);
  }
  return entry;
}

/** Follows a media query in state, so a phone-sized window re-lays out on rotate. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const entry = mediaEntry(query);
      entry.listeners.add(notify);
      if (entry.listeners.size === 1) entry.mql.addEventListener("change", entry.onChange);
      return () => {
        entry.listeners.delete(notify);
        if (entry.listeners.size === 0) {
          entry.mql.removeEventListener("change", entry.onChange);
          if (mediaEntries.get(query) === entry) mediaEntries.delete(query);
        }
      };
    },
    [query],
  );
  const getSnapshot = useCallback(() => mediaEntry(query).mql.matches, [query]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useNarrow(): boolean {
  return useMediaQuery(NARROW_QUERY);
}

function onResize(notify: () => void): () => void {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
}

/** Whether `window.innerWidth >= minWidth`, rendering only when that changes rather than on every pixel of a resize. */
export function useWindowMinWidth(minWidth: number): boolean {
  return useSyncExternalStore(onResize, () => window.innerWidth >= minWidth);
}
