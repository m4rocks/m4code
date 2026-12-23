import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * An element, or a Radix part, that only adds how it looks: `slot` names it (`data-slot`), and a caller's own classes win
 * over `classes`. A part that decides anything is a component of its own.
 */
export function part<T extends React.ElementType>(tag: T, slot: string, classes?: string) {
  const Tag: React.ElementType = tag
  function Part({ className, ...props }: React.ComponentProps<T>) {
    return <Tag data-slot={slot} className={classes === undefined ? className : cn(classes, className)} {...props} />
  }
  Part.displayName = slot
  return Part
}
