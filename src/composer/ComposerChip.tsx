import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

/**
 * One chip in the composer (`tone="card"`, inside the box) or in the quieter context strip just beneath it
 * (`tone="strip"`: device, project, branch).
 */
export function ComposerChip({
  tone = "card",
  className,
  ...props
}: ComponentProps<typeof Button> & { tone?: "card" | "strip" }) {
  return (
    <Button
      variant={tone === "strip" ? "ghost" : "outline"}
      size="sm"
      className={cn(
        "min-w-0 font-normal shadow-none",
        tone === "strip"
          ? "h-6 gap-1 rounded-md border-transparent bg-transparent px-1.5 text-[11.5px] text-muted-foreground/65 hover:bg-row-hover/60 hover:text-foreground data-[state=open]:bg-row-hover/70 data-[state=open]:text-foreground dark:border-transparent dark:bg-transparent dark:hover:bg-row-hover/60"
          : "h-7 gap-1.5 rounded-md border-border bg-card px-2 text-[12.5px] text-foreground/90 hover:bg-accent data-[state=open]:bg-accent dark:border-border dark:bg-card dark:hover:bg-accent",
        className,
      )}
      {...props}
    />
  );
}
