import * as React from "react"

import { Loader2Icon } from "lucide-react"

import { cn } from "@/lib/utils"

function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <Loader2Icon
      role="status"
      aria-label="Loading"
      className={cn("size-4 animate-[spin-smooth_0.8s_linear_infinite]", className)}
      {...props}
    />
  )
}

export { Spinner }
