"use client"

import * as React from "react"
import { Popover as PopoverPrimitive, Slot } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { cn } from "@/lib/utils"
import { Drawer, DrawerContent, DrawerTrigger } from "@/ui/drawer"

const NarrowPopoverContext = React.createContext(false)

function Popover({
  open,
  defaultOpen,
  onOpenChange,
  modal,
  children,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  const narrow = useNarrow()
  if (narrow) {
    return (
      <NarrowPopoverContext.Provider value={true}>
        <Drawer open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange} modal={modal}>
          {children}
        </Drawer>
      </NarrowPopoverContext.Provider>
    )
  }
  return (
    <NarrowPopoverContext.Provider value={false}>
      <PopoverPrimitive.Root
        data-slot="popover"
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
        modal={modal}
        {...props}
      >
        {children}
      </PopoverPrimitive.Root>
    </NarrowPopoverContext.Provider>
  )
}

function PopoverTrigger({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  const narrow = React.useContext(NarrowPopoverContext)
  if (narrow) {
    return <DrawerTrigger data-slot="popover-trigger" {...props} />
  }
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

function PopoverContent({
  className,
  align = "center",
  alignOffset,
  side,
  sideOffset = 4,
  avoidCollisions,
  collisionBoundary,
  collisionPadding,
  arrowPadding,
  sticky,
  hideWhenDetached,
  children,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content>) {
  const narrow = React.useContext(NarrowPopoverContext)
  if (narrow) {
    return (
      <DrawerContent className={cn("p-4 select-none", className)} {...props}>
        {children}
      </DrawerContent>
    )
  }
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        avoidCollisions={avoidCollisions}
        collisionBoundary={collisionBoundary}
        collisionPadding={collisionPadding}
        arrowPadding={arrowPadding}
        sticky={sticky}
        hideWhenDetached={hideWhenDetached}
        className={cn(
          "z-50 w-72 origin-(--radix-popover-content-transform-origin) rounded-md bg-popover p-4 text-popover-foreground shadow-xl ring-1 ring-foreground/10 outline-hidden select-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      >
        {children}
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  )
}

function PopoverAnchor({
  asChild,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  const narrow = React.useContext(NarrowPopoverContext)
  if (narrow) {
    const Comp = asChild ? Slot.Slot : "div"
    return <Comp data-slot="popover-anchor" {...props} />
  }
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" asChild={asChild} {...props} />
}

export {
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverAnchor,
}
