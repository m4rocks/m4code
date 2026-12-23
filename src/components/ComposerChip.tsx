import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

/**
 * One chip in the composer (`tone="ghost"`, borderless inside the box), a settings field (`tone="card"`), or in the
 * quieter context strip just beneath the box (`tone="strip"`: device, project, branch). It gives way to its row: the text
 * in it is cut short before the row wraps.
 */
export function ComposerChip({
  tone = "card",
  className,
  ...props
}: ComponentProps<typeof Button> & { tone?: "card" | "ghost" | "strip" }) {
  return (
    <Button
      variant={tone === "card" ? "outline" : "ghost"}
      size="sm"
      className={cn(
        "min-w-0 shrink font-normal shadow-none",
        tone === "strip"
          ? "h-7 gap-1.5 rounded-md border-transparent bg-transparent px-2 text-[13px] text-muted-foreground tight:px-1.5 hover:bg-foreground/5 hover:text-foreground data-[state=open]:bg-foreground/5 data-[state=open]:text-foreground dark:border-transparent dark:bg-transparent dark:hover:bg-foreground/5"
          : tone === "ghost"
            ? "h-8 gap-1.5 rounded-lg border-transparent bg-transparent px-2 text-[14px] text-foreground/90 hover:bg-foreground/5 data-[state=open]:bg-foreground/5 dark:border-transparent dark:bg-transparent dark:hover:bg-foreground/5"
            : "h-8 gap-1.5 rounded-lg bg-card px-2.5 text-[14px] text-foreground/90 hover:bg-accent data-[state=open]:bg-accent dark:bg-card dark:hover:bg-accent",
        className,
      )}
      {...props}
    />
  );
}
