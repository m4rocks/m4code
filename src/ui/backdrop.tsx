import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * The one backdrop behind anything that opens over the app (dialogs, alert dialogs, sheets, the right column's
 * overlay): the page shows through, dimmed and blurred. Radix overlays take the class; anything else uses `Backdrop`.
 */
export const backdropClassName =
  "bg-background/50 backdrop-blur-sm data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"

/** A backdrop that is its own element: a click on it closes what it sits under. */
function Backdrop({ className, ...props }: React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      tabIndex={-1}
      data-slot="backdrop"
      data-state="open"
      className={cn("cursor-default", backdropClassName, className)}
      {...props}
    />
  )
}

export { Backdrop }

/** Whether a dialog, menu, listbox or overlay is open: it owns the keyboard, so a key there must never reach the app behind. */
export function overlayOpen(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="backdrop"], [data-slot="dialog-overlay"]',
    ) !== null
  );
}
