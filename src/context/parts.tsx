import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";

/** Small, shared pieces of the right sidebar's sections: a meter, a label/value row, and quiet icon buttons. */

export interface MeterProps {
  /** 0..1. */
  value: number;
  tone?: "primary" | "warning";
  className?: string;
}

export function Meter({ value, tone = "primary", className }: MeterProps) {
  const width = `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`;
  return (
    <div className={cn("h-1 w-full overflow-hidden rounded-full bg-track", className)}>
      <div
        className={cn("h-full rounded-full transition-[width] duration-300", tone === "warning" ? "bg-warning" : "bg-foreground/70")}
        style={{ width }}
      />
    </div>
  );
}

export interface MetaRowProps {
  label: string;
  children: ReactNode;
  title?: string;
}

export function MetaRow({ label, children, title }: MetaRowProps) {
  return (
    <div className="flex items-baseline gap-2 px-1 py-0.5 text-xs" title={title}>
      <span className="shrink-0 text-subtle-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate text-right text-muted-foreground">{children}</span>
    </div>
  );
}

export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="px-1 py-0.5 text-xs text-subtle-foreground">{children}</p>;
}

export interface IconActionProps {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
}

/** An icon-only button that always has a name: screen readers read the label, a pointer gets the tooltip. */
export function IconAction({ icon: Icon, label, onClick, disabled = false, className }: IconActionProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          className={cn(
            "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none",
            "hover:bg-accent hover:text-foreground focus-visible:ring-[2px] focus-visible:ring-ring/50",
            "disabled:pointer-events-none disabled:opacity-40",
            className,
          )}
        >
          <Icon aria-hidden="true" className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
