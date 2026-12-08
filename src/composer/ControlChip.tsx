import type { ComponentProps } from "react";
import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * The composer footer's chip: a picker's trigger and a toggle look the same, so the row reads as one control
 * strip. `data-state=open` comes from the dropdown trigger, and keeps the chip lit while its menu is open.
 */
export function ControlChip({
  className,
  chevron = false,
  children,
  ...props
}: ComponentProps<"button"> & { chevron?: boolean }) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-7 max-w-52 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground outline-none transition-colors",
        "hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
        "data-[state=open]:bg-accent data-[state=open]:text-foreground",
        "aria-pressed:bg-accent aria-pressed:text-foreground",
        "disabled:pointer-events-none disabled:opacity-50",
        "[&_svg]:size-3.5 [&_svg]:shrink-0",
        className,
      )}
      {...props}
    >
      {children}
      {chevron ? <ChevronDown className="text-subtle-foreground" aria-hidden="true" /> : null}
    </button>
  );
}

/** The muted heading inside a picker's menu. */
export function ControlMenuLabel({ children }: { children: string }) {
  return (
    <div className="px-2 py-1 text-xs font-medium text-muted-foreground select-none">{children}</div>
  );
}
