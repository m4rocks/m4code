import { useState, type ReactNode } from "react"

import { Collapsible, CollapsibleContent } from "@/ui/collapsible"
import { cn } from "@/lib/utils"

const GROW = "duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up"
const FADE = "duration-150 data-open:animate-in data-open:fade-in data-open:slide-in-from-bottom-1 data-closed:animate-out data-closed:fade-out data-closed:slide-out-to-bottom-1"

/**
 * Something that comes and goes: it grows open when `children` arrive and closes over the last of them when they turn
 * null, so what is around it slides instead of jumping. What is there from the start is simply there. Keep this mounted
 * and change its children. With `fade` it takes no part in the layout and only fades, for what floats over the page;
 * `className` then places it.
 */
export function Reveal({ children, fade = false, className }: { children: ReactNode; fade?: boolean; className?: string }) {
  const shown = children !== null && children !== undefined && children !== false
  // What it held last, to close over. Adjusted while rendering, as an effect would show one empty frame; keeping it
  // current while shown means closing over the latest content rather than what it opened with.
  const [last, setLast] = useState(children)
  if (shown && last !== children) setLast(children)
  return (
    <Collapsible open={shown}>
      <CollapsibleContent
        // On its way out it is only a picture of what was there.
        inert={!shown}
        className={cn(fade ? FADE : GROW, className)}
      >
        {shown ? children : last}
      </CollapsibleContent>
    </Collapsible>
  )
}
