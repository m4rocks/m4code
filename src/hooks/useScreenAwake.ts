import { useEffect } from "react";

/**
 * Keeps a phone's screen on while `active`, as a native app does while you watch something happen. Touch screens
 * only: a desktop's screen is the host's business (`wake_lock`). The browser drops the lock whenever the page is
 * hidden, so it is asked for again each time the page comes back.
 */
export function useScreenAwake(active: boolean): void {
  useEffect(() => {
    if (!active || !("wakeLock" in navigator) || !matchMedia("(pointer: coarse)").matches) return;
    let lock: WakeLockSentinel | null = null;
    let stopped = false;
    const acquire = () => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock
        .request("screen")
        .then((sentinel) => {
          if (stopped) void sentinel.release();
          else lock = sentinel;
        })
        .catch(() => {
          // Refused (low battery, a setting): the screen sleeps as usual.
        });
    };
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", acquire);
      void lock?.release();
    };
  }, [active]);
}
