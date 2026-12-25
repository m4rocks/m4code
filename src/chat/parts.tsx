import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";
import { useNow } from "@/hooks/useNow";
import { Button } from "@/ui/button";

import { formatDuration } from "./timeline/status.logic";

export function MessageActionButton({
  label,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof Button>, "aria-label"> & { label: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      title={label}
      aria-label={label}
      className={cn(
        "size-6 rounded-md text-subtle-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground [&_svg:not([class*='size-'])]:size-[15px]",
        className,
      )}
      {...props}
    >
      {children}
    </Button>
  );
}

/** `dock::chip`: the pill above the message box that folds live state into one line. It floats over the conversation,
 * so it is raised like a popover. */
export function DockChip({
  children,
  lead,
  onClick,
}: {
  children: ReactNode;
  lead: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={false}
      onClick={onClick}
      className={cn(
        "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] shadow-xl ring-1 ring-foreground/10 outline-none transition-colors",
        "bg-popover text-muted-foreground hover:text-foreground",
        // Kept opaque under a pointer or focus: `row-hover` is translucent and would show the conversation through it.
        "focus-visible:text-foreground focus-visible:ring-ring",
      )}
    >
      <span className="flex shrink-0 items-center">{lead}</span>
      <span className="max-w-[280px] overflow-hidden text-ellipsis whitespace-nowrap">
        {children}
      </span>
    </button>
  );
}

/** How long ago `startedAt` was, ticking every second. */
export function LiveElapsed({ startedAt }: { startedAt: number }) {
  return <>{formatDuration(Math.max(0, useNow(1000) - startedAt))}</>;
}

/** Whether a dialog, menu, listbox or overlay is open: it owns the keyboard, so a key there must never reach the conversation behind. */
export function overlayOpen(): boolean {
  return (
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="backdrop"], [data-slot="dialog-overlay"]',
    ) !== null
  );
}

/** Stands for generated UI that is still being written, or whose renderer is still loading. */
export function DrawingUi() {
  return (
    <div
      role="status"
      aria-label="Rendering UI"
      className="my-4 flex items-center gap-2 rounded-lg bg-card px-3.5 py-2.5 text-[13px] text-muted-foreground"
    >
      <span className="shimmer">Drawing UI…</span>
    </div>
  );
}
