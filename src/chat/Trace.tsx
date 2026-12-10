import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

/**
 * The chat's own small parts, ported from the old app's `panels::ui` and `thread::elements`: the badge a report line
 * carries, the 20px icon button a message's actions use, and the chip above the message box. The step lines
 * themselves are shadcn's AI Elements `trace` (`@/ui/trace`).
 */

/** `trace_badge`: a 4px-radius chip inside a trace line. */
export function TraceBadge({
  children,
  tone = "subtle",
}: {
  children: ReactNode;
  tone?: "subtle" | "busy" | "failed" | "ended";
}) {
  return (
    <span
      className={cn(
        "shrink-0 rounded-md border px-1.5 py-0.5 text-[12px] leading-none whitespace-nowrap",
        tone === "busy" && "border-panel-border bg-card text-busy",
        tone === "failed" &&
          "border-destructive-subtle-border bg-destructive-subtle text-destructive",
        tone === "ended" && "border-panel-border bg-card text-muted-foreground",
        tone === "subtle" && "border-border bg-card text-subtle-foreground",
      )}
    >
      {children}
    </span>
  );
}

/**
 * A message's action: a 27px square (`size-6` on the 4.5px spacing step), a 15px icon, muted until the pointer reaches it. Other props reach
 * the button, so it can be a menu's trigger.
 */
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
