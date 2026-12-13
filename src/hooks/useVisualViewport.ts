import { useEffect, useRef, useState } from "react";

/** Minimum vertical viewport shrinkage (px) treated as an open soft keyboard rather than browser chrome resizing. */
const KEYBOARD_THRESHOLD_PX = 120;

export interface VisualViewportState {
  /** Exact visual viewport height (px) on narrow viewports; null when disabled or unavailable. */
  height: number | null;
  /** Vertical offset (px) when iOS Safari pans the visual viewport above the keyboard. */
  offsetTop: number;
  keyboardOpen: boolean;
}

const CLOSED: VisualViewportState = { height: null, offsetTop: 0, keyboardOpen: false };

function readVisualViewport(baselineHeight: number): VisualViewportState {
  const vv = typeof window === "undefined" ? null : window.visualViewport;
  if (!vv) return CLOSED;
  // Ignore pinch-zoomed viewports where `vv.height` shrinks by `1 / vv.scale` without a keyboard.
  if (vv.scale > 1.01) return CLOSED;
  const full = Math.max(window.innerHeight, document.documentElement.clientHeight, baselineHeight);
  const height = Math.round(vv.height);
  const offsetTop = Math.max(0, Math.round(vv.offsetTop));
  const keyboardOpen = full - vv.height * vv.scale >= KEYBOARD_THRESHOLD_PX;
  return { height, offsetTop, keyboardOpen };
}

function writeVars(state: VisualViewportState): void {
  const style = document.documentElement.style;
  if (state.height !== null) style.setProperty("--vvh", `${state.height}px`);
  else style.removeProperty("--vvh");
  if (state.offsetTop > 0) style.setProperty("--vv-top", `${state.offsetTop}px`);
  else style.removeProperty("--vv-top");
}

/**
 * Tracks the mobile visual viewport and soft keyboard via `window.visualViewport`. On iOS Safari / standalone PWAs,
 * focusing an input pans the layout viewport instead of shrinking `100dvh`, pushing the top bar off screen. Pinning
 * the shell (and `--vvh` / `--vv-top`) to `visualViewport.height` + `offsetTop` keeps the top bar and composer in view.
 */
export function useVisualViewport(enabled: boolean): VisualViewportState {
  const baselineRef = useRef(0);
  const [state, setState] = useState<VisualViewportState>(() => (enabled ? readVisualViewport(0) : CLOSED));

  useEffect(() => {
    const vv = window.visualViewport;
    if (!enabled || !vv) {
      writeVars(CLOSED);
      return;
    }
    let rafId: number | null = null;
    const sync = () => {
      // Update baseline when no keyboard is shrinking the viewport (and handle orientation changes).
      const layoutHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
      if (vv.scale <= 1.01 && Math.abs(layoutHeight - vv.height) < KEYBOARD_THRESHOLD_PX) {
        baselineRef.current = Math.max(layoutHeight, Math.round(vv.height));
      }
      if (window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      const next = readVisualViewport(baselineRef.current);
      writeVars(next);
      setState((cur) =>
        cur.height === next.height && cur.offsetTop === next.offsetTop && cur.keyboardOpen === next.keyboardOpen
          ? cur
          : next,
      );
    };
    const scheduleSync = () => {
      sync();
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        sync();
      });
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    window.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("focusin", scheduleSync);
    window.addEventListener("focusout", scheduleSync);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      window.removeEventListener("scroll", sync);
      window.removeEventListener("focusin", scheduleSync);
      window.removeEventListener("focusout", scheduleSync);
      writeVars(CLOSED);
    };
  }, [enabled]);

  return enabled ? state : CLOSED;
}
