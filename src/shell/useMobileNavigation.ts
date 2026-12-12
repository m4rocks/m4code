import { useCallback, useEffect, useRef, useState, type TouchEvent } from "react";

export type MobilePage = "sessions" | "thread";

type NavMarker = "thread" | "overlay";

const EDGE_ZONE_PX = 36;
const SWIPE_COMMIT_PX = 72;
const SWIPE_FLICK_PX = 36;
const SWIPE_FLICK_VELOCITY = 0.35;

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
  try {
    if (currentNavMarker() === marker) return;
    const base =
      window.history.state && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : {};
    window.history.pushState({ ...base, m4codeNav: marker }, "");
  } catch {
    // Restricted history environment.
  }
}

/**
 * Coordinates mobile back navigation for both Android's hardware/gesture back button (`history.pushState` +
 * `popstate`) and iPhone's left-edge swipe-back gesture.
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
  const [swipeX, setSwipeX] = useState(0);
  const swipeRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    locked: boolean;
  } | null>(null);
  // Counts programmatic `history.back()` calls so their asynchronous `popstate` events are ignored rather than
  // stepping back a second time (e.g. closing an overlay kicking the user out of the thread).
  const pendingPopsRef = useRef(0);

  const stateRef = useRef({ narrow, mobilePage, hasOverlay, setMobilePage, closeOverlay });
  useEffect(() => {
    stateRef.current = { narrow, mobilePage, hasOverlay, setMobilePage, closeOverlay };
  });

  const popNavMarker = useCallback((marker: NavMarker) => {
    try {
      if (currentNavMarker() !== marker) return;
      pendingPopsRef.current += 1;
      window.history.back();
    } catch {
      // Restricted history environment.
    }
  }, []);

  // Push a history entry only when entering the thread page (not when an overlay closes while already on the thread).
  useEffect(() => {
    if (!narrow || mobilePage !== "thread") return;
    pushNavMarker("thread");
  }, [narrow, mobilePage]);

  useEffect(() => {
    if (!narrow || !hasOverlay) return;
    pushNavMarker("overlay");
  }, [narrow, hasOverlay]);

  useEffect(() => {
    const onPopState = () => {
      if (pendingPopsRef.current > 0) {
        pendingPopsRef.current -= 1;
        return;
      }
      const current = stateRef.current;
      if (!current.narrow) return;
      if (current.hasOverlay) {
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

  const dismissOverlay = useCallback(() => {
    closeOverlay();
    if (stateRef.current.narrow) popNavMarker("overlay");
  }, [closeOverlay, popNavMarker]);

  const onTouchStart = useCallback(
    (event: TouchEvent<HTMLDivElement>) => {
      if (!narrow || mobilePage !== "thread" || hasOverlay || event.touches.length !== 1) return;
      const touch = event.touches[0]!;
      if (touch.clientX > EDGE_ZONE_PX) return;
      swipeRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        startTime: performance.now(),
        locked: false,
      };
    },
    [narrow, mobilePage, hasOverlay],
  );

  const onTouchMove = useCallback((event: TouchEvent<HTMLDivElement>) => {
    const active = swipeRef.current;
    if (active === null || event.touches.length !== 1) return;
    const touch = event.touches[0]!;
    const dx = touch.clientX - active.startX;
    const dy = touch.clientY - active.startY;

    if (!active.locked) {
      if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) {
        swipeRef.current = null;
        setSwipeX(0);
        return;
      }
      if (dx > 10 && dx > Math.abs(dy) * 1.4) {
        active.locked = true;
      } else {
        return;
      }
    }

    const clamped = Math.max(0, Math.min(window.innerWidth, dx));
    setSwipeX(clamped);
  }, []);

  const finishSwipe = useCallback(
    (event: TouchEvent<HTMLDivElement>, cancelled: boolean) => {
      const active = swipeRef.current;
      if (active === null) return;
      swipeRef.current = null;
      const wasLocked = active.locked;
      setSwipeX(0);
      if (cancelled || !wasLocked) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - active.startX;
      const elapsed = Math.max(1, performance.now() - active.startTime);
      const velocity = dx / elapsed;
      if (dx >= SWIPE_COMMIT_PX || (dx >= SWIPE_FLICK_PX && velocity >= SWIPE_FLICK_VELOCITY)) {
        goToSessions();
      }
    },
    [goToSessions],
  );

  const onTouchEnd = useCallback(
    (event: TouchEvent<HTMLDivElement>) => finishSwipe(event, false),
    [finishSwipe],
  );

  const onTouchCancel = useCallback(
    (event: TouchEvent<HTMLDivElement>) => finishSwipe(event, true),
    [finishSwipe],
  );

  return {
    swipeX,
    goToSessions,
    dismissOverlay,
    swipeHandlers: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel },
  };
}
