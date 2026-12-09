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
