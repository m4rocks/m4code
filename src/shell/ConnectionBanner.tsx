import { LoaderCircle } from "lucide-react";

import { useAppStore } from "@/runtime/store";

/** A strip above the panels while the socket is down. The workspace stays readable; it is just stale. */
export function ConnectionBanner() {
  const status = useAppStore((state) => state.status);
  if (status === "open" || status === "connecting") return null;

  const offline = status === "offline";

  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-center gap-2 border-b border-notice-border bg-notice px-3 py-1 text-xs text-warning"
    >
      <LoaderCircle className="size-3 animate-spin" />
      {offline ? "Offline. Still trying to reach the host…" : "Reconnecting to the host…"}
    </div>
  );
}
