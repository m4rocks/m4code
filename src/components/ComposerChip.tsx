import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

/**
 * One chip in the composer (`tone="ghost"`, borderless inside the box), a settings field (`tone="card"`), or in the
 * quieter context strip just beneath the box (`tone="strip"`: device, project, branch).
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
        "min-w-0 font-normal shadow-none",
        tone === "strip"
          ? "h-7 gap-1.5 rounded-md border-transparent bg-transparent px-2 text-[13px] text-subtle-foreground hover:bg-row-hover/60 hover:text-foreground data-[state=open]:bg-row-hover/70 data-[state=open]:text-foreground dark:border-transparent dark:bg-transparent dark:hover:bg-row-hover/60"
          : tone === "ghost"
            ? "h-8 gap-1.5 rounded-lg border-transparent bg-transparent px-2 text-[14px] text-foreground/90 hover:bg-row-hover data-[state=open]:bg-row-hover dark:border-transparent dark:bg-transparent dark:hover:bg-row-hover"
            : "h-8 gap-1.5 rounded-lg border-border bg-card px-2.5 text-[14px] text-foreground/90 hover:bg-accent data-[state=open]:bg-accent dark:border-border dark:bg-card dark:hover:bg-accent",
        className,
      )}
      {...props}
    />
  );
}
