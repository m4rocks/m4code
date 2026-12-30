import { useEffect, useRef, type ReactNode } from "react";

import { takesTyping } from "@/lib/typing";
import { cn } from "@/lib/utils";
import { Backdrop } from "@/ui/backdrop";

/**
 * A side pane when the window is too narrow to keep it beside the conversation: it opens over the conversation,
 * which shows through a translucent, blurred backdrop. A click on the backdrop or Escape closes it.
 */
export function RightOverlay({
  size,
  onClose,
  children,
}: {
  /** How much of the conversation it takes: the context cards, or the universal split pane. */
  size: "cards" | "full";
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (panel.current !== null && !panel.current.contains(document.activeElement)) {
      panel.current.focus({ preventScroll: true });
    }
    return () => {
      if (previous !== null && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Node && panel.current?.contains(event.target) && takesTyping(event.target)) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="absolute inset-0 z-30 flex justify-end">
      <Backdrop aria-label="Close the side panel" onClick={onClose} className="absolute inset-0" />
      <div
        key={size}
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Side panel"
        tabIndex={-1}
        className={cn(
          "relative h-full w-full animate-in fade-in-0 slide-in-from-right-6 outline-none duration-200 max-md:slide-in-from-right-full max-md:duration-300 max-md:ease-out",
          size === "full" ? "bg-card" : "max-w-[300px] rounded-l-[var(--sheet-radius)] bg-background pt-[var(--panel-gap)]",
        )}
      >
        {children}
      </div>
    </div>
  );
}
