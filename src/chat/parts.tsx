import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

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
  open = false,
  onClick,
}: {
  children: ReactNode;
  lead: ReactNode;
  open?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onClick}
      className={cn(
        "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] shadow-xl ring-1 ring-foreground/10 outline-none transition-colors",
        open
          ? "bg-accent text-foreground"
          : "bg-popover text-muted-foreground hover:text-foreground",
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
