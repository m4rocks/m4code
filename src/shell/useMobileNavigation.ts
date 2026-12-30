import { useEffect, useEffectEvent, useLayoutEffect, useState } from "react";

import { registerBackStep, THREAD_ENTRY } from "@/lib/backEntries";

export type MobilePage = "sessions" | "thread";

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
  // A wider layout still shows the same conversation. Keep its entry through rotation so returning to
  // portrait doesn't push a fresh one and discard Forward history.
  const [tracked, setTracked] = useState(false);
  const inThread = mobilePage === "thread" && (narrow || tracked);
  if (tracked !== inThread) setTracked(inThread);
  const backToSessions = useEffectEvent(() => setMobilePage("sessions"));
  const backToThread = useEffectEvent(closeOverlay);

  // The pane and a detail inside it can open together. Put the outer steps in place before child effects run.
  useLayoutEffect(() => {
    if (inThread) return registerBackStep(() => backToSessions(), THREAD_ENTRY);
  }, [inThread]);
  useLayoutEffect(() => {
    if (narrow && inThread && hasOverlay) return registerBackStep(() => backToThread());
  }, [narrow, inThread, hasOverlay]);

  useEffect(() => {
    if (!narrow || inThread) return;
    const onPopState = (event: PopStateEvent) => {
      if (event.state?.m4codeSheet === THREAD_ENTRY) setMobilePage("thread");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [narrow, inThread, setMobilePage]);

  return { goToSessions: () => setMobilePage("sessions") };
}
