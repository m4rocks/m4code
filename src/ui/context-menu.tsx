import * as React from "react"
import { ContextMenu as ContextMenuPrimitive, Slot } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { Drawer, useDrawer } from "@/ui/drawer"
import {
  MenuContent,
  MenuContext,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  type MenuKind,
} from "@/ui/menu"

const WIDE: MenuKind = {
  primitive: ContextMenuPrimitive,
  slot: "context-menu",
  chevronClassName: "ml-auto",
  narrow: false,
}
const NARROW: MenuKind = { ...WIDE, narrow: true }

/** How many `ContextMenuContent`s a narrow window has mounted: with none, there is nothing to open. */
const ContentCountContext = React.createContext<React.RefObject<number> | null>(null)
const LONG_PRESS_MS = 450
const MOVE_SLOP_PX = 10

function ContextMenu(props: React.ComponentProps<typeof ContextMenuPrimitive.Root>) {
  const narrow = useNarrow()
  const contentCountRef = React.useRef(0)
  return (
    <MenuContext.Provider value={narrow ? NARROW : WIDE}>
      <ContentCountContext.Provider value={narrow ? contentCountRef : null}>
        {narrow ? <Drawer {...props} /> : <ContextMenuPrimitive.Root data-slot="context-menu" {...props} />}
      </ContentCountContext.Provider>
    </MenuContext.Provider>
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
  const contentCountRef = React.useContext(ContentCountContext)
  const timerRef = React.useRef<number | null>(null)
  const originRef = React.useRef<{ x: number; y: number } | null>(null)

  // Only open when a ContextMenuContent is mounted (e.g. SessionList only mounts content for an actual row).
  const hasContent = () => (contentCountRef?.current ?? 0) > 0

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
        if (disabled || event.defaultPrevented || !hasContent()) return
        event.preventDefault()
        drawer?.setOpen(true)
      }}
      onTouchStart={(event: React.TouchEvent<HTMLSpanElement>) => {
        onTouchStart?.(event)
        if (disabled || event.touches.length !== 1) {
          cancelPress()
          return
        }
        const touch = event.touches[0]!
        originRef.current = { x: touch.clientX, y: touch.clientY }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          if (hasContent()) drawer?.setOpen(true)
        }, LONG_PRESS_MS)
      }}
      onTouchMove={(event: React.TouchEvent<HTMLSpanElement>) => {
        onTouchMove?.(event)
        if (event.touches.length !== 1) {
          cancelPress()
          return
        }
        if (originRef.current === null) return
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

function ContextMenuTrigger(props: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  const { narrow } = React.useContext(MenuContext)
  if (narrow) return <MobileContextMenuTrigger {...props} />
  return <ContextMenuPrimitive.Trigger data-slot="context-menu-trigger" {...props} />
}

function ContextMenuContent(props: React.ComponentProps<typeof MenuContent>) {
  const contentCountRef = React.useContext(ContentCountContext)
  React.useLayoutEffect(() => {
    if (contentCountRef === null) return
    contentCountRef.current += 1
    return () => {
      contentCountRef.current -= 1
    }
  }, [contentCountRef])
  return <MenuContent {...props} />
}

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  MenuItem as ContextMenuItem,
  MenuSeparator as ContextMenuSeparator,
  MenuSub as ContextMenuSub,
  MenuSubContent as ContextMenuSubContent,
  MenuSubTrigger as ContextMenuSubTrigger,
}
