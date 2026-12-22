import * as React from "react"
import { cn } from "@/lib/utils"

function Bubble({
  align = "start",
  className,
  ...props
}: React.ComponentProps<"div"> & { align?: "start" | "end" }) {
  return (
    <div
      data-slot="bubble"
      data-variant="muted"
      data-align={align}
      className={cn(
        "group/bubble relative flex w-fit max-w-[92%] min-w-0 md:max-w-[80%] flex-col gap-1 group-data-[align=end]/message:self-end data-[align=end]:self-end *:data-[slot=bubble-content]:bg-muted",
        className
      )}
      {...props}
    />
  )
}

function BubbleContent({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="bubble-content"
      className={cn(
        "w-fit max-w-full min-w-0 overflow-hidden rounded-xl border border-transparent px-3 py-2 text-sm leading-relaxed wrap-break-word group-data-[align=end]/bubble:self-end",
        className
      )}
      {...props}
    />
  )
}

export { Bubble, BubbleContent }
