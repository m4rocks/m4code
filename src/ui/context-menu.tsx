"use client"

import * as React from "react"
import { ChevronRightIcon } from "lucide-react"
import { ContextMenu as ContextMenuPrimitive, Slot } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { haptic } from "@/lib/haptics"
import { cn } from "@/lib/utils"
import {
  Drawer,
  DrawerContent,
  DrawerMenuItem,
  DrawerMenuSeparator,
  DrawerMenuSub,
  DrawerMenuSubContent,
  DrawerMenuSubTrigger,
  useDrawer,
} from "@/ui/drawer"

interface NarrowContextMenuValue {
  hasContent: () => boolean
  registerContent: () => () => void
}

const NarrowContextMenuContext = React.createContext<NarrowContextMenuValue | null>(null)
const LONG_PRESS_MS = 450
const MOVE_SLOP_PX = 10

function ContextMenu({
  onOpenChange,
  modal,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Root>) {
  const narrow = useNarrow()
  const contentCountRef = React.useRef(0)
  const ctx = React.useMemo<NarrowContextMenuValue>(
    () => ({
      hasContent: () => contentCountRef.current > 0,
      registerContent: () => {
        contentCountRef.current += 1
        return () => {
          contentCountRef.current = Math.max(0, contentCountRef.current - 1)
        }
      },
    }),
    [],
  )
  if (narrow) {
    return (
      <NarrowContextMenuContext.Provider value={ctx}>
        <Drawer onOpenChange={onOpenChange} modal={modal}>
          {children}
        </Drawer>
      </NarrowContextMenuContext.Provider>
    )
  }
  return (
    <NarrowContextMenuContext.Provider value={null}>
      <ContextMenuPrimitive.Root
        data-slot="context-menu"
        onOpenChange={onOpenChange}
        modal={modal}
        {...props}
      >
        {children}
      </ContextMenuPrimitive.Root>
    </NarrowContextMenuContext.Provider>
  )
}

function MobileContextMenuTrigger({
  asChild,
  disabled,
  onContextMenu,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onTouchCancel,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  const drawer = useDrawer()
  const menuCtx = React.useContext(NarrowContextMenuContext)
  const timerRef = React.useRef<number | null>(null)
  const originRef = React.useRef<{ x: number; y: number } | null>(null)

  const openIfAvailable = React.useCallback(() => {
    // Only open when a ContextMenuContent is mounted (e.g. SessionList only mounts content for an actual row).
    if (!menuCtx?.hasContent()) return
    haptic("medium")
    drawer?.setOpen(true)
  }, [drawer, menuCtx])

  const cancelPress = React.useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    originRef.current = null
  }, [])

  React.useEffect(() => cancelPress, [cancelPress])

  const Comp = asChild ? Slot.Slot : "span"
  return (
    <Comp
      data-slot="context-menu-trigger"
      onContextMenu={(event: React.MouseEvent<HTMLSpanElement>) => {
        onContextMenu?.(event)
        if (disabled || event.defaultPrevented || !menuCtx?.hasContent()) return
        event.preventDefault()
        drawer?.setOpen(true)
      }}
      onTouchStart={(event: React.TouchEvent<HTMLSpanElement>) => {
        onTouchStart?.(event)
        if (disabled || event.touches.length !== 1) return
        const touch = event.touches[0]!
        originRef.current = { x: touch.clientX, y: touch.clientY }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          openIfAvailable()
        }, LONG_PRESS_MS)
      }}
      onTouchMove={(event: React.TouchEvent<HTMLSpanElement>) => {
        onTouchMove?.(event)
        if (originRef.current === null || event.touches.length === 0) return
        const touch = event.touches[0]!
        if (
          Math.abs(touch.clientX - originRef.current.x) > MOVE_SLOP_PX ||
          Math.abs(touch.clientY - originRef.current.y) > MOVE_SLOP_PX
        ) {
          cancelPress()
        }
      }}
      onTouchEnd={(event: React.TouchEvent<HTMLSpanElement>) => {
        onTouchEnd?.(event)
        cancelPress()
      }}
      onTouchCancel={(event: React.TouchEvent<HTMLSpanElement>) => {
        onTouchCancel?.(event)
        cancelPress()
      }}
      {...props}
    />
  )
}

function ContextMenuTrigger({
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  const narrow = React.useContext(NarrowContextMenuContext) !== null
  if (narrow) {
    return <MobileContextMenuTrigger {...props} />
  }
  return (
    <ContextMenuPrimitive.Trigger data-slot="context-menu-trigger" {...props} />
  )
}

function ContextMenuSub({
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Sub>) {
  const narrow = React.useContext(NarrowContextMenuContext) !== null
  if (narrow) {
    return <DrawerMenuSub>{children}</DrawerMenuSub>
  }
  return (
    <ContextMenuPrimitive.Sub data-slot="context-menu-sub" {...props}>
      {children}
    </ContextMenuPrimitive.Sub>
  )
}

function ContextMenuSubTrigger({
  className,
  inset,
  children,
  textValue,
  asChild,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) {
  const narrow = React.useContext(NarrowContextMenuContext) !== null
  if (narrow) {
    return (
      <DrawerMenuSubTrigger
        inset={inset}
        className={className}
        {...(props as React.ComponentProps<"button">)}
      >
        {children}
      </DrawerMenuSubTrigger>
    )
  }
  return (
    <ContextMenuPrimitive.SubTrigger
      data-slot="context-menu-sub-trigger"
      data-inset={inset}
      textValue={textValue}
      asChild={asChild}
      className={cn(
        "flex cursor-default items-center gap-2 rounded-md px-2.5 py-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[inset]:pl-8 data-[state=open]:bg-accent data-[state=open]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </ContextMenuPrimitive.SubTrigger>
  )
}

function ContextMenuSubContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubContent>) {
  const narrow = React.useContext(NarrowContextMenuContext) !== null
  if (narrow) {
    return (
      <DrawerMenuSubContent className={className}>
        {children}
      </DrawerMenuSubContent>
    )
  }
  return (
    <ContextMenuPrimitive.SubContent
      data-slot="context-menu-sub-content"
      className={cn(
        "z-50 min-w-[8rem] origin-(--radix-context-menu-content-transform-origin) overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-lg data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
        className
      )}
      {...props}
    >
      {children}
    </ContextMenuPrimitive.SubContent>
  )
}

function ContextMenuContent({
  className,
  alignOffset,
  avoidCollisions,
  collisionBoundary,
  collisionPadding,
  sticky,
  hideWhenDetached,
  loop,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Content>) {
  const menuCtx = React.useContext(NarrowContextMenuContext)
  React.useLayoutEffect(() => {
    if (menuCtx === null) return
    return menuCtx.registerContent()
  }, [menuCtx])

  if (menuCtx !== null) {
    return (
      <DrawerContent className={cn("p-2", className)} {...props}>
        <div role="menu" className="flex flex-col gap-0.5">
          {children}
        </div>
      </DrawerContent>
    )
  }
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        data-slot="context-menu-content"
        alignOffset={alignOffset}
        avoidCollisions={avoidCollisions}
        collisionBoundary={collisionBoundary}
        collisionPadding={collisionPadding}
        sticky={sticky}
        hideWhenDetached={hideWhenDetached}
        loop={loop}
        className={cn(
          "z-50 max-h-(--radix-context-menu-content-available-height) min-w-[8rem] origin-(--radix-context-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      >
        {children}
      </ContextMenuPrimitive.Content>
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuItem({
  className,
  inset,
  variant = "default",
  disabled,
  onSelect,
  textValue,
  asChild,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  const narrow = React.useContext(NarrowContextMenuContext) !== null
  if (narrow) {
    return (
      <DrawerMenuItem
        inset={inset}
        variant={variant}
        disabled={disabled}
        onSelect={onSelect}
        className={className}
        {...(props as Omit<React.ComponentProps<"button">, "onSelect">)}
      >
        {children}
      </DrawerMenuItem>
    )
  }
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-inset={inset}
      data-variant={variant}
      disabled={disabled}
      onSelect={onSelect}
      textValue={textValue}
      asChild={asChild}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-md px-2.5 py-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:*:[svg]:text-destructive!",
        className
      )}
      {...props}
    >
      {children}
    </ContextMenuPrimitive.Item>
  )
}

function ContextMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  const narrow = React.useContext(NarrowContextMenuContext) !== null
  if (narrow) {
    return <DrawerMenuSeparator className={className} {...props} />
  }
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
}
