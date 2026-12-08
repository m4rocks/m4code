import { ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";

/**
 * One collapsible group of the right sidebar: a quiet uppercase header with an optional count and actions, and
 * its body. Sections remember nothing across sessions; they open by default so the panel reads in one glance.
 */

export interface PanelSectionProps {
  title: string;
  /** A count or short state, shown after the title. */
  badge?: ReactNode;
  /** Controls that live beside the header, such as a refresh or a collapse-all. */
  actions?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}

export function PanelSection({ title, badge, actions, defaultOpen = true, children }: PanelSectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-b border-border/60 last:border-b-0">
      <div className="flex h-8 items-center gap-1">
        <CollapsibleTrigger
          className={cn(
            "group flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left outline-none",
            "hover:text-foreground focus-visible:ring-[2px] focus-visible:ring-ring/50",
          )}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 shrink-0 text-subtle-foreground transition-transform duration-150",
              open && "rotate-90",
            )}
          />
          <span className="truncate text-[10px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {title}
          </span>
          {badge !== undefined && <span className="shrink-0 text-[10px] text-subtle-foreground">{badge}</span>}
        </CollapsibleTrigger>
        {actions !== undefined && <div className="flex shrink-0 items-center gap-0.5 pr-1">{actions}</div>}
      </div>
      <CollapsibleContent>
        <div className="pb-2">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
