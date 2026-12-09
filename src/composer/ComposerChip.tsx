import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

/**
 * One chip in the message box's footer: model, permission, project, branch. They share one look, so a footer of
 * chips reads as one row of controls rather than a mix of styles.
 */
export function ComposerChip({ className, ...props }: ComponentProps<typeof Button>) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={cn(
        "h-7 min-w-0 gap-1.5 rounded-md border-border bg-card px-2 text-[12.5px] font-normal text-foreground/90 shadow-none",
        "hover:bg-accent data-[state=open]:bg-accent dark:border-border dark:bg-card dark:hover:bg-accent",
        className,
      )}
      {...props}
    />
  );
}
