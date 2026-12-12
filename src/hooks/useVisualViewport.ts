import { useEffect, useState } from "react";

/** Minimum vertical viewport shrinkage (px) treated as an open soft keyboard rather than browser chrome resizing. */
const KEYBOARD_THRESHOLD_PX = 120;

export interface VisualViewportState {
  /** Exact visual viewport height (px) while a soft keyboard is open; null otherwise so CSS `h-full` / `100dvh` applies. */
  height: number | null;
  /** Vertical offset (px) when iOS Safari pans the visual viewport above the keyboard. */
  offsetTop: number;
  keyboardOpen: boolean;
}

const CLOSED: VisualViewportState = { height: null, offsetTop: 0, keyboardOpen: false };

function readVisualViewport(): VisualViewportState {
  const vv = typeof window === "undefined" ? null : window.visualViewport;
  if (!vv) return CLOSED;
  // Ignore pinch-zoomed viewports where `vv.height` shrinks by `1 / vv.scale` without a keyboard.
  if (vv.scale > 1.01) return CLOSED;
  const keyboardOpen = window.innerHeight - vv.height * vv.scale >= KEYBOARD_THRESHOLD_PX;
  return keyboardOpen
    ? { height: Math.round(vv.height), offsetTop: Math.max(0, Math.round(vv.offsetTop)), keyboardOpen: true }
    : CLOSED;
}

/**
 * Tracks the mobile soft keyboard via `window.visualViewport`. On iOS Safari / standalone PWAs, `100dvh` and
 * `env(safe-area-inset-bottom)` keep reserving the home-indicator strip above the keyboard; pinning the shell to
 * `visualViewport.height` + `offsetTop` and dropping bottom safe-area padding keeps the composer flush.
 */
export function useVisualViewport(enabled: boolean): VisualViewportState {
  const [state, setState] = useState<VisualViewportState>(() => (enabled ? readVisualViewport() : CLOSED));

  useEffect(() => {
    const vv = window.visualViewport;
    if (!enabled || !vv) return;
    const sync = () => {
      const next = readVisualViewport();
      setState((cur) =>
        cur.height === next.height && cur.offsetTop === next.offsetTop && cur.keyboardOpen === next.keyboardOpen
          ? cur
          : next,
      );
      if (next.keyboardOpen && (window.scrollY !== 0 || vv.offsetTop !== 0)) window.scrollTo(0, 0);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
    };
  }, [enabled]);

  return enabled ? state : CLOSED;
}
