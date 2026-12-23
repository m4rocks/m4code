import { useCallback, useEffect, useRef } from "react";

import { pushHistoryEntry } from "@/lib/backEntries";

export type MobilePage = "sessions" | "thread";

type NavMarker = "thread" | "overlay";

/** True while `SettingsDialog` owns the top of browser history so its closing `popstate` does not also pop the thread. */
let settingsHistoryActive = false;
/** Counts programmatic `history.go()` calls made outside this hook (e.g. closing Settings via X/Escape). */
let externalIgnoredPops = 0;

export function setSettingsHistoryActive(active: boolean): void {
  settingsHistoryActive = active;
}

export function ignoreNextNavPop(): void {
  externalIgnoredPops += 1;
}

function currentNavMarker(): NavMarker | null {
  try {
    const state = window.history.state as { m4codeNav?: unknown } | null;
    if (state?.m4codeNav === "thread" || state?.m4codeNav === "overlay") return state.m4codeNav;
  } catch {
    // Restricted history environment.
  }
  return null;
}

function pushNavMarker(marker: NavMarker): void {
  if (currentNavMarker() !== marker) pushHistoryEntry({ m4codeNav: marker });
}

/**
 * Syncs mobile page and overlay state with browser history (`history.pushState` + `popstate`) so native iOS
 * back-swipe and Android's back button dismiss overlays first and then return to the session list.
 */
export function useMobileNavigation({
  narrow,
  mobilePage,
  setMobilePage,
  hasOverlay,
  closeOverlay,
}: {
  narrow: boolean;
  mobilePage: MobilePage;
  setMobilePage: (page: MobilePage) => void;
  hasOverlay: boolean;
  closeOverlay: () => void;
}) {
  // Counts programmatic `history.back()` calls so their asynchronous `popstate` events are ignored rather than
  // stepping back a second time (e.g. closing an overlay kicking the user out of the thread).
  const pendingPopsRef = useRef(0);

  const stateRef = useRef({ narrow, mobilePage, hasOverlay, setMobilePage, closeOverlay });
  useEffect(() => {
    stateRef.current = { narrow, mobilePage, hasOverlay, setMobilePage, closeOverlay };
  });

  // Whether the overlay's history entry is already gone, because a back gesture is what closed it.
  const overlayPoppedRef = useRef(false);
  const hadOverlayRef = useRef(false);

  const popNavMarker = useCallback((marker: NavMarker) => {
    try {
      if (currentNavMarker() !== marker) return;
      pendingPopsRef.current += 1;
      window.history.back();
    } catch {
      // Restricted history environment.
    }
  }, []);

  useEffect(() => {
    if (!narrow || mobilePage !== "thread") return;
    pushNavMarker("thread");
  }, [narrow, mobilePage]);

  useEffect(() => {
    if (!narrow) return;
    if (hasOverlay) {
      hadOverlayRef.current = true;
      overlayPoppedRef.current = false;
      pushNavMarker("overlay");
      return;
    }
    // However it closed (its own button, a command, its content going away), its history entry goes with it, or the
    // next back gesture would seem to do nothing.
    if (!hadOverlayRef.current) return;
    hadOverlayRef.current = false;
    if (!overlayPoppedRef.current) popNavMarker("overlay");
  }, [narrow, hasOverlay, popNavMarker]);

  useEffect(() => {
    const onPopState = () => {
      if (externalIgnoredPops > 0) {
        externalIgnoredPops -= 1;
        return;
      }
      if (pendingPopsRef.current > 0) {
        pendingPopsRef.current -= 1;
        return;
      }
      if (settingsHistoryActive) return;
      try {
        const state = window.history.state as { m4codeSettings?: unknown } | null;
        if (state?.m4codeSettings !== undefined) return;
      } catch {
        // Restricted history environment.
      }
      const current = stateRef.current;
      if (!current.narrow) return;
      if (current.hasOverlay) {
        overlayPoppedRef.current = true;
        current.closeOverlay();
        return;
      }
      if (current.mobilePage === "thread") {
        current.setMobilePage("sessions");
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const goToSessions = useCallback(() => {
    setMobilePage("sessions");
    if (stateRef.current.narrow) popNavMarker("thread");
  }, [setMobilePage, popNavMarker]);

  return { goToSessions };
}
