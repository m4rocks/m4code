import { useEffect, useRef, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { Backdrop } from "@/ui/backdrop";

/**
 * The right column when the window is too narrow to keep it beside the conversation: it opens over the conversation,
 * which shows through a translucent, blurred backdrop. A click on the backdrop or Escape closes it.
 */
export function RightOverlay({
  size,
  onClose,
  children,
}: {
  /** How much of the conversation it takes: the cards, the GitHub pane, or all of it (the editor). */
  size: "cards" | "github" | "full";
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Escape inside the panel belongs to it first (the GitHub pane steps back with it).
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="absolute inset-0 z-30 flex justify-end">
      <Backdrop aria-label="Close the side panel" onClick={onClose} className="absolute inset-0" />
      <div
        ref={panel}
        className={cn(
          "relative h-full w-full animate-in fade-in-0 slide-in-from-right-6 duration-200",
          size === "full" ? "bg-background" : "pl-[var(--panel-gap)]",
          size === "cards" && "max-w-[300px]",
          size === "github" && "max-w-[560px]",
        )}
      >
        {children}
      </div>
    </div>
  );
}
