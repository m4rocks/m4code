import { ChevronDown } from "lucide-react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

/** The header of something folded away at the foot of the sidebar: what it holds, how many, and a press to open it. */
export function FoldRow({ label, count, expanded, onToggle, className, ...props }: Omit<ComponentProps<"button">, "children" | "onClick"> & {
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className={cn(
        "flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
      {...props}
    >
      <span className="shrink-0">{label}</span>
      <span data-shelf-count className="ms-auto shrink-0 tabular-nums">{count}</span>
      <ChevronDown
        aria-hidden
        className={cn("size-3.5 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)]", !expanded && "-rotate-90")}
      />
    </button>
  );
}
