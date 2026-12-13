import * as React from "react"
import { ChevronRightIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { haptic } from "@/lib/haptics"
import { cn } from "@/lib/utils"
import { backdropClassName } from "@/ui/backdrop"

/**
 * Shared bottom drawer rendered on mobile viewports (`useNarrow()`). Overlay primitives (`ContextMenu`,
 * `DropdownMenu`, `Popover`, `Select`, `Dialog`, `AlertDialog`) delegate to this root so every popup, menu
 * and modal becomes a consistent bottom sheet with a drag handle, backdrop blur, safe-area padding and
 * swipe-down-to-dismiss.
 */

interface DrawerContextValue {
  open: boolean
  setOpen: (open: boolean) => void
}

const DrawerContext = React.createContext<DrawerContextValue | null>(null)

function useDrawer() {
  return React.useContext(DrawerContext)
}

function Drawer({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const open = controlledOpen ?? uncontrolledOpen

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange],
  )

  const value = React.useMemo(() => ({ open, setOpen }), [open, setOpen])

  return (
    <DrawerContext.Provider value={value}>
      {/* Mobile bottom drawers are always modal so they render the shared backdrop and trap focus. */}
      <DialogPrimitive.Root data-slot="drawer" open={open} onOpenChange={setOpen} {...props} modal>
        {children}
      </DialogPrimitive.Root>
    </DrawerContext.Provider>
  )
}

function DrawerTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="drawer-trigger" {...props} />
}

function DrawerClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="drawer-close" {...props} />
}

/** Drag-down-to-dismiss handle state for bottom drawers. */
function useSwipeToDismiss(onDismiss: () => void) {
  const [dragY, setDragY] = React.useState(0)
  const dragging = React.useRef<{ startY: number; startTime: number } | null>(null)

  const handleProps = {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.currentTarget.setPointerCapture(event.pointerId)
      dragging.current = { startY: event.clientY, startTime: performance.now() }
      setDragY(0)
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      if (dragging.current === null) return
      const delta = Math.max(0, event.clientY - dragging.current.startY)
      setDragY(delta)
    },
    onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragging.current
      if (start === null) return
      dragging.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
      const delta = Math.max(0, event.clientY - start.startY)
      const elapsed = Math.max(1, performance.now() - start.startTime)
      const velocity = delta / elapsed
      setDragY(0)
      if (delta > 80 || (delta > 24 && velocity > 0.4)) {
        haptic("light")
        onDismiss()
      }
    },
    onPointerCancel: () => {
      dragging.current = null
      setDragY(0)
    },
  }

  return { dragY, handleProps }
}

/** Shared bottom-drawer surface classes so `Dialog` and `AlertDialog` match `DrawerContent` pixel for pixel. */
export const drawerSurfaceClassName =
  "fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] w-full max-w-none flex-col overflow-hidden rounded-t-2xl border-t border-panel-border bg-popover text-popover-foreground shadow-xl outline-none pb-[env(safe-area-inset-bottom)] data-[state=open]:animate-[drawer-slide-up_220ms_cubic-bezier(0.32,0.72,0,1)] data-[state=closed]:animate-[drawer-slide-down_180ms_cubic-bezier(0.32,0.72,0,1)]"

function DrawerHandle({
  dragHandleProps,
}: {
  dragHandleProps?: React.HTMLAttributes<HTMLDivElement>
}) {
  return (
    <div
      data-slot="drawer-handle"
      className="flex shrink-0 cursor-grab touch-none justify-center pt-2.5 pb-1.5 active:cursor-grabbing"
      {...dragHandleProps}
    >
      <div className="h-1 w-10 rounded-full bg-muted-foreground/30" aria-hidden />
    </div>
  )
}

function DrawerContent({
  className,
  children,
  title = "Options",
  style,
  // Taken out so a caller's own focusing (a picker's search field) does not run in a drawer: see below.
  onOpenAutoFocus: _onOpenAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  /** Accessible title announced by screen readers for the drawer dialog. */
  title?: string
}) {
  const drawer = useDrawer()
  const dismiss = React.useCallback(() => drawer?.setOpen(false), [drawer])
  const { dragY, handleProps } = useSwipeToDismiss(dismiss)

  return (
    <DialogPrimitive.Portal data-slot="drawer-portal">
      <DialogPrimitive.Overlay
        data-slot="drawer-overlay"
        className={cn("fixed inset-0 z-50", backdropClassName)}
      />
      <DialogPrimitive.Content
        data-slot="drawer-content"
        aria-describedby={undefined}
        style={{
          ...style,
          ...(dragY > 0 ? { transform: `translateY(${dragY}px)`, transition: "none" } : undefined),
        }}
        className={drawerSurfaceClassName}
        {...props}
        // A drawer opens without focusing a field in it: on a phone that raises the keyboard over the list the user
        // came to pick from. Focus rests on the drawer itself, so it is still announced and Escape still closes it.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true })
        }}
      >
        <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
        <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
        <DrawerHandle dragHandleProps={handleProps} />
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain",
            className,
            "w-full max-w-none max-h-none",
          )}
        >
          {children}
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}

/** Shared drawer menu item used by `DropdownMenu` and `ContextMenu` on mobile. */
function DrawerMenuItem({
  className,
  inset,
  variant = "default",
  disabled,
  onSelect,
  onClick,
  children,
  ...props
}: Omit<React.ComponentProps<"button">, "onSelect"> & {
  inset?: boolean
  variant?: "default" | "destructive"
  onSelect?: (event: Event) => void
}) {
  const drawer = useDrawer()

  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      data-slot="drawer-menu-item"
      data-inset={inset}
      data-variant={variant}
      data-disabled={disabled ? "" : undefined}
      onClick={(event) => {
        if (disabled) return
        onClick?.(event)
        const selectEvent = new Event("select", { cancelable: true })
        onSelect?.(selectEvent)
        if (!selectEvent.defaultPrevented && !event.defaultPrevented) {
          drawer?.setOpen(false)
        }
      }}
      className={cn(
        "relative flex w-full cursor-default items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm outline-hidden select-none active:bg-accent active:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:pointer-events-none disabled:opacity-50 data-[inset]:pl-8 data-[variant=destructive]:text-destructive data-[variant=destructive]:active:bg-destructive/15 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:*:[svg]:text-destructive!",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  )
}

function DrawerMenuSeparator({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      role="separator"
      data-slot="drawer-menu-separator"
      className={cn("-mx-1 my-1.5 h-px bg-border", className)}
      {...props}
    />
  )
}

interface DrawerSubContextValue {
  open: boolean
  toggle: () => void
}

const DrawerSubContext = React.createContext<DrawerSubContextValue | null>(null)

function DrawerMenuSub({ children }: { children?: React.ReactNode }) {
  const [open, setOpen] = React.useState(false)
  const value = React.useMemo(
    () => ({ open, toggle: () => setOpen((current) => !current) }),
    [open],
  )
  return (
    <DrawerSubContext.Provider value={value}>
      <div data-slot="drawer-menu-sub" className="flex flex-col">
        {children}
      </div>
    </DrawerSubContext.Provider>
  )
}

function DrawerMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<"button"> & { inset?: boolean }) {
  const sub = React.useContext(DrawerSubContext)
  return (
    <button
      type="button"
      data-slot="drawer-menu-sub-trigger"
      data-inset={inset}
      data-state={sub?.open ? "open" : "closed"}
      aria-expanded={sub?.open ?? false}
      onClick={() => sub?.toggle()}
      className={cn(
        "flex w-full cursor-default items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm outline-hidden select-none active:bg-accent active:text-accent-foreground data-[inset]:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon
        className={cn("ml-auto size-[17px] transition-transform", sub?.open && "rotate-90")}
      />
    </button>
  )
}

function DrawerMenuSubContent({
  className,
  children,
  ...props
}: React.ComponentProps<"div">) {
  const sub = React.useContext(DrawerSubContext)
  if (!sub?.open) return null
  return (
    <div
      data-slot="drawer-menu-sub-content"
      className={cn("ml-3 flex flex-col border-l border-border pl-2", className)}
      {...props}
    >
      {children}
    </div>
  )
}

export {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerHandle,
  DrawerMenuItem,
  DrawerMenuSeparator,
  DrawerMenuSub,
  DrawerMenuSubContent,
  DrawerMenuSubTrigger,
  DrawerTrigger,
  useDrawer,
  useSwipeToDismiss,
}
