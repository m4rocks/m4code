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

/** `dock::chip`: the pill above the message box that folds live state into one line. */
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
        "flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[13px] shadow-xs outline-none transition-colors",
        open
          ? "border-ring bg-accent text-foreground"
          : "border-panel-border bg-background text-muted-foreground hover:bg-row-hover hover:text-foreground",
        "focus-visible:bg-row-hover focus-visible:text-foreground",
      )}
    >
      <span className="flex shrink-0 items-center">{lead}</span>
      <span className="max-w-[280px] overflow-hidden text-ellipsis whitespace-nowrap">
        {children}
      </span>
    </button>
  );
}
