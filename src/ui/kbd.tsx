import { cn } from "@/lib/utils"

function Kbd({ className, children, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none",
        "[&_svg:not([class*='size-'])]:size-3",
        "[[data-slot=tooltip-content]_&]:bg-background/20 [[data-slot=tooltip-content]_&]:text-background dark:[[data-slot=tooltip-content]_&]:bg-background/10",
        className
      )}
      {...props}
    >
      {/* Geist's line box sits lower than its capitals, which drew every key label high. Trimming the label to cap
          height and baseline centres the glyphs themselves; a browser without text-box keeps the old position. */}
      <span className="[text-box:trim-both_cap_alphabetic]">{children}</span>
    </kbd>
  )
}

export { Kbd }
