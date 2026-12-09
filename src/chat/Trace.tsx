import { ChevronDown, ChevronRight } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * The chat's own primitives, ported from the old app's `panels::ui` and `thread::elements`: one 22-high line per
 * step with a 14-wide leading slot, the rail that indents what a step opens, the small badges and keycaps those
 * lines carry, and the 20px icon button a message's actions use.
 */

/** `trace_line`: the compact row a thought, a tool call or a run of them sits on. */
export function TraceLine({
  children,
  open,
  collapsible = true,
  onToggle,
  label,
  className,
}: {
  children: ReactNode;
  open?: boolean;
  collapsible?: boolean;
  onToggle?: () => void;
  label?: string;
  className?: string;
}) {
  const classes = cn(
    "flex w-full min-w-0 items-center gap-[7px] overflow-hidden rounded-[6px] px-[6px] py-[3px] text-left",
    "text-[12px] leading-[1.4] outline-none",
    collapsible ? "cursor-pointer hover:bg-accent focus-visible:bg-accent" : "cursor-default",
    className,
  );
  if (!collapsible) {
    return <div className={classes}>{children}</div>;
  }
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open ?? false}
      aria-label={label}
      className={classes}
    >
      {children}
    </button>
  );
}

/** The 14-wide slot each trace line starts with, so every icon lines up under the one above. */
export function TraceLeading({ children }: { children: ReactNode }) {
  return <span className="flex w-[14px] shrink-0 items-center justify-center">{children}</span>;
}

/**
 * A trace line's title: one line, cut with an ellipsis. With a description beside it the title stops at 360 so the
 * preview keeps room; without one it takes the row.
 */
export function TraceTitle({
  children,
  className,
  withDescription = false,
}: {
  children: ReactNode;
  className?: string;
  withDescription?: boolean;
}) {
  return (
    <span
      className={cn(
        "min-w-0 overflow-hidden text-ellipsis whitespace-nowrap",
        withDescription ? "shrink max-w-[360px]" : "flex-1",
        className,
      )}
    >
      {children}
    </span>
  );
}

/** The muted one-liner a collapsed row shows under its title. */
export function TraceDescription({ children }: { children: ReactNode }) {
  return (
    <span className="min-w-0 flex-1 overflow-hidden text-[11.5px] text-ellipsis whitespace-nowrap text-subtle-foreground">
      {children}
    </span>
  );
}

/** The chevron at the end of a collapsible trace line. */
export function TraceChevron({ open }: { open: boolean }) {
  return (
    <span className="flex shrink-0 items-center text-subtle-foreground">
      {open ? (
        <ChevronDown className="size-3" aria-hidden />
      ) : (
        <ChevronRight className="size-3" aria-hidden />
      )}
    </span>
  );
}

/** `trace_content`: what a trace line opens, indented under a 1px rail that sits below the leading icon. */
export function TraceContent({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("ml-[12px] border-l border-border pl-[12px]", className)}>{children}</div>
  );
}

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
        "shrink-0 rounded-[4px] border px-[5px] text-[10.5px] leading-[14px] whitespace-nowrap",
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

/** `kbd`: a shortcut keycap, 18 high, in the surface's own colours. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[4px] border border-panel-border bg-secondary px-[4px] text-[10.5px] font-medium whitespace-nowrap text-muted-foreground",
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * A message's action: 20 square, 5px radius, a 12.5px icon, muted until the pointer reaches it. Other props reach
 * the button, so it can be a menu's trigger.
 */
export function MessageActionButton({
  label,
  className,
  children,
  ...props
}: Omit<ComponentProps<"button">, "aria-label"> & { label: string }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={cn(
        "flex size-[20px] shrink-0 items-center justify-center rounded-[5px] text-subtle-foreground transition-colors outline-none",
        "hover:bg-secondary-hover hover:text-foreground focus-visible:bg-secondary-hover focus-visible:text-foreground",
        "data-[state=open]:bg-secondary-hover data-[state=open]:text-foreground",
        "disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-subtle-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </button>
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
        "flex h-[22px] shrink-0 items-center gap-[5px] rounded-full border px-[8px] text-[11.5px] outline-none transition-colors",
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
