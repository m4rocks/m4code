import * as React from "react"
import { Popover as PopoverPrimitive, Slot } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { cn } from "@/lib/utils"
import { Drawer, DrawerContent, DrawerTrigger } from "@/ui/drawer"
import { popupClassName, withoutPlacement } from "@/ui/popup"

const NarrowPopoverContext = React.createContext(false)

function Popover(props: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  const narrow = useNarrow()
  return (
    <NarrowPopoverContext.Provider value={narrow}>
      {narrow ? <Drawer {...props} /> : <PopoverPrimitive.Root data-slot="popover" {...props} />}
    </NarrowPopoverContext.Provider>
  )
}

function PopoverTrigger(props: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  const Trigger = React.useContext(NarrowPopoverContext) ? DrawerTrigger : PopoverPrimitive.Trigger
  return <Trigger data-slot="popover-trigger" {...props} />
}

function PopoverContent({
  className,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content>) {
  const narrow = React.useContext(NarrowPopoverContext)
  if (narrow) {
    return <DrawerContent className={cn("p-4 select-none", className)} {...withoutPlacement(props)} />
  }
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        sideOffset={4}
        className={cn(popupClassName, "w-72 p-4 outline-hidden select-none", className)}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}

/** What an open popover sits beside when it has no trigger. A drawer sits beside nothing, so there it is only the child. */
function PopoverAnchor(props: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  const narrow = React.useContext(NarrowPopoverContext)
  if (narrow) {
    const { asChild, ...rest } = props
    const Comp = asChild ? Slot.Slot : "div"
    return <Comp data-slot="popover-anchor" {...rest} />
  }
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />
}

export {
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverAnchor,
}
