import { useEffect, useState } from "react";

import { useAppStore } from "@/runtime/store";
import { Spinner } from "@/ui/spinner";

/** Hide brief network hiccups and mobile wake handoffs so the app feels local instead of flashing banners. */
const RECONNECT_GRACE_MS = 4_000;

/** A strip above the panels while the socket is down. The workspace stays readable; it is just stale. */
export function ConnectionBanner() {
  const status = useAppStore((state) => state.status);
  const [delayed, setDelayed] = useState(false);

  useEffect(() => {
    if (status !== "reconnecting") return;
    const timer = setTimeout(() => setDelayed(true), RECONNECT_GRACE_MS);
    return () => {
      clearTimeout(timer);
      setDelayed(false);
    };
  }, [status]);

  if (status === "open" || status === "connecting") return null;
  if (status === "reconnecting" && !delayed) return null;

  const offline = status === "offline";

  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-center gap-2 bg-notice px-3 py-1 text-xs text-warning"
    >
      <Spinner className="size-[13px]" />
      {offline ? "Offline. Still trying to reach the host…" : "Reconnecting to the host…"}
    </div>
  );
}
