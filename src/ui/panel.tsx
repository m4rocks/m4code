import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * A flat card in the right sidebar: rounded corners, no border and no shadow, separated from the canvas by its
 * surface colour (`bg-card`) and from neighbouring cards by the panel gutter.
 */
export function Panel({
  children,
  className,
  as: Tag = "section",
}: {
  children: ReactNode;
  className?: string;
  as?: "section"| "aside"| "div"| "main";
}) {
  return (
    <Tag
      className={cn(
        "flex min-h-0 min-w-0 shrink-0 flex-col gap-1.5 overflow-hidden rounded-[var(--panel-radius)] bg-card p-2",
        className,
      )}
    >
      {children}
    </Tag>
  );
}

/** A card's heading: a small semibold label, in line with the rows under it. */
export function PanelLabel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-between gap-2 px-2.5 pt-1 pb-0.5 text-[11.5px] font-semibold text-subtle-foreground uppercase",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** The rows inside a card, a hair apart. */
export function PanelRows({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex flex-col gap-0.5", className)}>{children}</div>;
}

/** A row inside a card: as tall as a small button (`h-7`), with its lead and label. */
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
  const Tag = onClick === undefined ? "div": "button";
  return (
    <Tag
      {...(onClick === undefined ? {} : { type: "button"as const, onClick, disabled })}
      title={title}
      className={cn(
        "flex h-7 w-full min-w-0 items-center gap-2.5 rounded-md px-2.5 text-left text-[14px] leading-[1.35] outline-none transition-colors",
        // The same hover as a menu item, so every list of actions in the app reads alike.
        onClick === undefined ? "": "cursor-pointer hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent",
        active && "bg-row-active",
        // One dimming, not two on top of an already subtle colour.
        disabled === true && "pointer-events-none opacity-60",
        className,
      )}
    >
      {children}
    </Tag>
  );
}
