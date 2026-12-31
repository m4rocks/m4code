import { useEffect, useRef, useState } from "react";

/** Minimum vertical viewport shrinkage (px) treated as an open soft keyboard rather than browser chrome resizing. */
const KEYBOARD_THRESHOLD_PX = 120;

interface VisualViewportReading {
  /** Exact visual viewport height (px); null when the visual viewport is unavailable or zoomed. */
  height: number | null;
  /** Vertical offset (px) when iOS Safari pans the visual viewport above the keyboard. */
  offsetTop: number;
  keyboardOpen: boolean;
}

const CLOSED: VisualViewportReading = { height: null, offsetTop: 0, keyboardOpen: false };

function readVisualViewport(baselineHeight: number): VisualViewportReading {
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

/** Whether the focused element is one that can raise a soft keyboard. */
function hasEditableFocus(): boolean {
  const active = typeof document === "undefined" ? null : document.activeElement;
  return active instanceof Element && active.matches("input, textarea, select, [contenteditable]");
}

/**
 * Tracks the mobile visual viewport and soft keyboard via `window.visualViewport`. On iOS Safari / standalone PWAs,
 * focusing an input pans the layout viewport instead of shrinking `100dvh`, pushing the top bar off screen. Pinning
 * the shell (and `--vvh` / `--vv-top`) to `visualViewport.height` + `offsetTop` keeps the top bar and composer in view.
 *
 * Every resize/scroll/focus event funnels through one rAF-coalesced sync, and the CSS variables are written only
 * when they change, so a keyboard animation costs style writes — not renders. The only React state is the
 * `keyboardOpen` boolean, which flips once per keyboard open/close rather than once per frame.
 */
export function useVisualViewport(enabled: boolean): boolean {
  const baselineRef = useRef(0);
  const [keyboardOpen, setKeyboardOpen] = useState(() =>
    enabled ? readVisualViewport(0).keyboardOpen : false,
  );
  // Follow `enabled` during render: turning it off forgets an open keyboard, so turning it back on waits for a reading.
  if (!enabled && keyboardOpen) setKeyboardOpen(false);

  useEffect(() => {
    const vv = window.visualViewport;
    // What the CSS variables currently hold, so an unchanged frame writes nothing.
    let writtenHeight: string | null | undefined;
    let writtenTop: string | null | undefined;
    const writeVars = (reading: VisualViewportReading) => {
      const style = document.documentElement.style;
      const height = reading.height === null ? null : `${reading.height}px`;
      if (height !== writtenHeight) {
        writtenHeight = height;
        if (height === null) style.removeProperty("--vvh");
        else style.setProperty("--vvh", height);
      }
      const top = reading.offsetTop > 0 ? `${reading.offsetTop}px` : null;
      if (top !== writtenTop) {
        writtenTop = top;
        if (top === null) style.removeProperty("--vv-top");
        else style.setProperty("--vv-top", top);
      }
    };
    if (!enabled || !vv) {
      writeVars(CLOSED);
      baselineRef.current = 0;
      return;
    }
    let rafId: number | null = null;
    let lastWidth = window.innerWidth;
    const sync = () => {
      // Update baseline when no keyboard is shrinking the viewport (and handle orientation changes). On Android
      // Chrome a keyboard shrinks innerHeight and clientHeight together with vv.height, so a matching layout height
      // is not enough: keep the taller baseline while an editable field has focus, until the view returns to it,
      // unless the width changed (rotation). A shrink with nothing editable focused is a window resize, not a keyboard.
      const layoutHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
      const width = window.innerWidth;
      const rotated = width !== lastWidth;
      lastWidth = width;
      const shrunk = baselineRef.current > 0 && baselineRef.current - layoutHeight >= KEYBOARD_THRESHOLD_PX;
      if (
        vv.scale <= 1.01 &&
        Math.abs(layoutHeight - vv.height) < KEYBOARD_THRESHOLD_PX &&
        (!shrunk || rotated || !hasEditableFocus())
      ) {
        baselineRef.current = Math.max(layoutHeight, Math.round(vv.height));
      }
      if (window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      const next = readVisualViewport(baselineRef.current);
      writeVars(next);
      setKeyboardOpen((open) => (open === next.keyboardOpen ? open : next.keyboardOpen));
    };
    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        sync();
      });
    };
    sync();
    vv.addEventListener("resize", scheduleSync);
    vv.addEventListener("scroll", scheduleSync);
    window.addEventListener("scroll", scheduleSync, { passive: true });
    window.addEventListener("focusin", scheduleSync);
    window.addEventListener("focusout", scheduleSync);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      vv.removeEventListener("resize", scheduleSync);
      vv.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("focusin", scheduleSync);
      window.removeEventListener("focusout", scheduleSync);
      writeVars(CLOSED);
    };
  }, [enabled]);

  return enabled ? keyboardOpen : false;
}
