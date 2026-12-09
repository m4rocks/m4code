import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * A card in the right sidebar: an 8px radius, a 1px outline, 4px of padding, and cards separated by the 6px gutter
 * rather than by hairlines. The sidebar has no fill of its own; a card is one step lighter than the page, with a
 * faint shadow, so it reads as raised above it.
 */
export function Panel({
  children,
  className,
  as: Tag = "section",
}: {
  children: ReactNode;
  className?: string;
  as?: "section" | "aside" | "div" | "main";
}) {
  return (
    <Tag
      className={cn(
        "flex min-h-0 min-w-0 shrink-0 flex-col gap-1 overflow-hidden rounded-[var(--panel-radius)] border border-panel-border bg-card p-1 shadow-xs",
        className,
      )}
    >
      {children}
    </Tag>
  );
}

/** A card's heading: the old app's 10.5px semibold label, 8px in and 4px down. */
export function PanelLabel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-between gap-2 px-2 pt-1 text-[10.5px] font-semibold text-subtle-foreground uppercase",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** The rows inside a card, 1px apart. */
export function PanelRows({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex flex-col gap-px", className)}>{children}</div>;
}

/** A row inside a card: 26px tall, 8px in, a 14px lead and its label. */
export function PanelRow({
  children,
  onClick,
  active,
  className,
  title,
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  active?: boolean;
  className?: string;
  title?: string;
  disabled?: boolean;
}) {
  const Tag = onClick === undefined ? "div" : "button";
  return (
    <Tag
      {...(onClick === undefined ? {} : { type: "button" as const, onClick, disabled })}
      title={title}
      className={cn(
        "flex h-[26px] w-full min-w-0 items-center gap-2 rounded-[6px] px-2 text-left text-[12.5px] leading-[1.35] outline-none transition-colors",
        // The same hover as a menu item, so every list of actions in the app reads alike.
        onClick === undefined ? "" : "cursor-pointer hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent",
        active && "bg-row-active",
        disabled === true && "pointer-events-none opacity-50",
        className,
      )}
    >
      {children}
    </Tag>
  );
}
