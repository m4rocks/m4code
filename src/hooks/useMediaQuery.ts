import { useEffect, useState } from "react";

/** Below this width the sidebars turn into sheets. */
export const NARROW_QUERY = "(max-width: 767px)";

/** Follows a media query in state, so a phone-sized window re-lays out on rotate. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);

  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);

  return matches;
}

export function useNarrow(): boolean {
  return useMediaQuery(NARROW_QUERY);
}

/** The window's width, followed as it is resized. */
export function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const update = () => setWidth(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return width;
}

/**
 * Whether `window.innerWidth >= minWidth`, updating React state only when the threshold is crossed instead of on
 * every pixel of a window resize.
 */
export function useWindowMinWidth(minWidth: number): boolean {
  const [matches, setMatches] = useState(() => window.innerWidth >= minWidth);
  const [seenMin, setSeenMin] = useState(minWidth);
  if (seenMin !== minWidth) {
    setSeenMin(minWidth);
    setMatches(window.innerWidth >= minWidth);
  }
  useEffect(() => {
    const update = () => {
      const next = window.innerWidth >= minWidth;
      setMatches((current) => (current === next ? current : next));
    };
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [minWidth]);
  return matches;
}
