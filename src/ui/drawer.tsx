import * as React from "react"
import { ChevronRightIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { useBackCloses } from "@/lib/backEntries"
import { cn } from "@/lib/utils"
import { backdropClassName } from "@/ui/backdrop"
import { part } from "@/ui/part"

/**
 * Shared bottom drawer rendered on mobile viewports (`useNarrow()`). Overlay primitives (`ContextMenu`,
 * `DropdownMenu`, `Popover`, `Select`, `Dialog`, `AlertDialog`) delegate to this root so every popup, menu
 * and modal becomes a consistent bottom sheet with a drag handle, backdrop blur, safe-area padding and
 * swipe-down-to-dismiss.
 */

interface DrawerContextValue {
  setOpen: (open: boolean) => void
}

const DrawerContext = React.createContext<DrawerContextValue | null>(null)

function useDrawer() {
  return React.useContext(DrawerContext)
}

/** Open state the caller controls, or that is kept here when it does not. */
export function useOpenState(
  controlled: boolean | undefined,
  defaultOpen: boolean,
  onOpenChange: ((open: boolean) => void) | undefined,
) {
  const [uncontrolled, setUncontrolled] = React.useState(defaultOpen)
  const setOpen = React.useCallback(
    (next: boolean) => {
      if (controlled === undefined) setUncontrolled(next)
      onOpenChange?.(next)
    },
    [controlled, onOpenChange],
  )
  return [controlled ?? uncontrolled, setOpen] as const
}

/** The root of anything that can be a bottom sheet: its content can close it, and so can going back. */
export function SheetRoot({
  primitive: Primitive,
  closesOnBack = true,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root> & {
  primitive: Pick<typeof DialogPrimitive, "Root">
  "data-slot": string
  closesOnBack?: boolean
}) {
  const [open, setOpen] = useOpenState(controlledOpen, defaultOpen, onOpenChange)
  useBackCloses(open && closesOnBack, () => setOpen(false))
  const value = React.useMemo(() => ({ setOpen }), [setOpen])

  return (
    <DrawerContext.Provider value={value}>
      <Primitive.Root open={open} onOpenChange={setOpen} {...props}>
        {children}
      </Primitive.Root>
    </DrawerContext.Provider>
  )
}

function Drawer(props: React.ComponentProps<typeof DialogPrimitive.Root>) {
  // Mobile bottom drawers are always modal so they render the shared backdrop and trap focus.
  return <SheetRoot primitive={DialogPrimitive} data-slot="drawer" {...props} modal />
}

const DrawerTrigger = part(DialogPrimitive.Trigger, "drawer-trigger")

/** Drag-down-to-dismiss handle state for bottom drawers. */
function useSwipeToDismiss(contentRef: React.RefObject<HTMLElement | null>, onDismiss: () => void) {
  const dragging = React.useRef<{
    pointerId: number
    startY: number
    lastY: number
    lastMoveTime: number
    velocity: number
  } | null>(null)
  const frame = React.useRef<number | null>(null)
  const latestDelta = React.useRef(0)
  const settleCleanup = React.useRef<(() => void) | null>(null)

  const cancelFrame = () => {
    if (frame.current === null) return
    cancelAnimationFrame(frame.current)
    frame.current = null
  }

  const cancelSettle = () => {
    settleCleanup.current?.()
    settleCleanup.current = null
  }

  const settle = () => {
    const content = contentRef.current
    if (!content) return
    cancelSettle()
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== content || event.propertyName !== "transform") return
      finish()
    }
    const finish = () => {
      content.removeEventListener("transitionend", onTransitionEnd)
      window.clearTimeout(timeout)
      settleCleanup.current = null
      content.style.transition = ""
      content.style.transform = ""
    }
    const timeout = window.setTimeout(finish, 220)
    settleCleanup.current = () => {
      content.removeEventListener("transitionend", onTransitionEnd)
      window.clearTimeout(timeout)
      settleCleanup.current = null
    }
    content.addEventListener("transitionend", onTransitionEnd)
    content.style.transition = "transform 180ms cubic-bezier(0.32, 0.72, 0, 1)"
    content.style.transform = "translate3d(0, 0, 0)"
  }

  const dismiss = () => {
    cancelSettle()
    const content = contentRef.current
    if (!content) {
      onDismiss()
      return
    }
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      content.removeEventListener("transitionend", onTransitionEnd)
      window.clearTimeout(timeout)
      settleCleanup.current = null
      content.style.animation = "none"
      onDismiss()
    }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== content || event.propertyName !== "transform") return
      finish()
    }
    const timeout = window.setTimeout(finish, 220)
    settleCleanup.current = () => {
      finished = true
      content.removeEventListener("transitionend", onTransitionEnd)
      window.clearTimeout(timeout)
      settleCleanup.current = null
    }
    content.addEventListener("transitionend", onTransitionEnd)
    // Start from the current finger offset instead of snapping back to 0 first.
    content.style.transition = "none"
    content.style.transform = `translate3d(0, ${latestDelta.current}px, 0)`
    void content.getBoundingClientRect()
    content.style.transition = "transform 180ms cubic-bezier(0.32, 0.72, 0, 1)"
    content.style.transform = "translateY(100%)"
  }

  React.useEffect(
    () => () => {
      cancelFrame()
      cancelSettle()
    },
    [],
  )

  const handleProps = {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      cancelFrame()
      cancelSettle()
      const content = contentRef.current
      if (content) {
        content.style.transition = "none"
        content.style.transform = ""
      }
      event.currentTarget.setPointerCapture(event.pointerId)
      latestDelta.current = 0
      dragging.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        lastY: event.clientY,
        lastMoveTime: performance.now(),
        velocity: 0,
      }
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragging.current
      if (start === null || start.pointerId !== event.pointerId) return
      latestDelta.current = Math.max(0, event.clientY - start.startY)
      const now = performance.now()
      const elapsed = Math.max(1, now - start.lastMoveTime)
      start.velocity = (event.clientY - start.lastY) / elapsed
      start.lastY = event.clientY
      start.lastMoveTime = now
      if (frame.current !== null) return
      frame.current = requestAnimationFrame(() => {
        frame.current = null
        const content = contentRef.current
        if (!content) return
        content.style.transition = "none"
        content.style.transform = `translate3d(0, ${latestDelta.current}px, 0)`
      })
    },
    onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragging.current
      if (start === null || start.pointerId !== event.pointerId) return
      dragging.current = null
      cancelFrame()
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
      const delta = Math.max(0, event.clientY - start.startY)
      latestDelta.current = delta
      const now = performance.now()
      const idle = Math.max(1, now - start.lastMoveTime)
      const velocity =
        now - start.lastMoveTime < 100
          ? event.clientY !== start.lastY
            ? (event.clientY - start.lastY) / idle
            : start.velocity
          : 0
      if (delta > 80 || (delta > 24 && velocity > 0.4)) {
        dismiss()
      } else {
        settle()
      }
    },
    onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragging.current
      if (start === null || start.pointerId !== event.pointerId) return
      dragging.current = null
      cancelFrame()
      settle()
    },
    onLostPointerCapture: (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragging.current
      if (start === null || start.pointerId !== event.pointerId) return
      dragging.current = null
      cancelFrame()
      settle()
    },
  }

  return { handleProps }
}

/** What a modal overlay is made of: Radix's `Dialog`, or its `AlertDialog`. */
export type ModalPrimitive = Pick<typeof DialogPrimitive, "Portal" | "Overlay" | "Content">

/** A bottom sheet on `primitive`: the backdrop, the surface with its drag handle, and the body that scrolls in it. */
export function SheetContent({
  primitive: Primitive,
  slot,
  className,
  bodyClassName,
  heading,
  footing,
  style,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  primitive: ModalPrimitive
  /** Names the parts: `<slot>-portal`, `<slot>-overlay` and `<slot>-content`. */
  slot: string
  bodyClassName: string
  /** What sits in the surface above the handle, and after the body. */
  heading?: React.ReactNode
  footing?: React.ReactNode
}) {
  const drawer = useDrawer()
  const contentRef = React.useRef<HTMLDivElement>(null)
  const { handleProps } = useSwipeToDismiss(contentRef, () => drawer?.setOpen(false))

  return (
    <Primitive.Portal data-slot={`${slot}-portal`}>
      <Primitive.Overlay data-slot={`${slot}-overlay`} className={cn("fixed inset-0 z-50", backdropClassName)} />
      <Primitive.Content
        data-slot={`${slot}-content`}
        style={style}
        className={cn(
          "fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] w-full max-w-none flex-col overflow-hidden rounded-t-2xl bg-popover text-popover-foreground shadow-xl outline-none pb-[env(safe-area-inset-bottom)] data-[state=open]:animate-[drawer-slide-up_220ms_cubic-bezier(0.32,0.72,0,1)] data-[state=closed]:animate-[drawer-slide-down_180ms_cubic-bezier(0.32,0.72,0,1)]",
          className,
        )}
        {...props}
        ref={contentRef}
      >
        {heading}
        <div
          data-slot="drawer-handle"
          className="flex shrink-0 cursor-grab touch-none justify-center pt-2.5 pb-1.5 active:cursor-grabbing"
          {...handleProps}
        >
          <div className="h-1 w-10 rounded-full bg-muted-foreground/30" aria-hidden />
        </div>
        <div
          className={cn(
            "min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain",
            bodyClassName,
            "w-full max-w-none max-h-none",
          )}
        >
          {children}
        </div>
        {footing}
      </Primitive.Content>
    </Primitive.Portal>
  )
}

function DrawerContent({
  className,
  title = "Options",
  // Taken out so a caller's own focusing (a picker's search field) does not run in a drawer: see below.
  onOpenAutoFocus: _onOpenAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  /** Accessible title announced by screen readers for the drawer dialog. */
  title?: string
}) {
  return (
    <SheetContent
      primitive={DialogPrimitive}
      slot="drawer"
      aria-describedby={undefined}
      bodyClassName={cn("flex flex-col", className)}
      heading={
        <>
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
        </>
      }
      {...props}
      // A drawer opens without focusing a field in it: on a phone that raises the keyboard over the list the user
      // came to pick from. Focus rests on the drawer itself, so it is still announced and Escape still closes it.
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        ;(event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true })
      }}
    />
  )
}

/** Shared drawer menu item used by `DropdownMenu` and `ContextMenu` on mobile. */
function DrawerMenuItem({
  className,
  variant = "default",
  disabled,
  onSelect,
  onClick,
  children,
  ...props
}: Omit<React.ComponentProps<"button">, "onSelect"> & {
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
        "relative flex w-full cursor-default items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm outline-hidden select-none active:bg-accent active:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:pointer-events-none disabled:opacity-50 data-[variant=destructive]:text-destructive data-[variant=destructive]:active:bg-destructive/15 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:*:[svg]:text-destructive!",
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
  children,
  ...props
}: React.ComponentProps<"button">) {
  const sub = React.useContext(DrawerSubContext)
  return (
    <button
      type="button"
      data-slot="drawer-menu-sub-trigger"
      data-state={sub?.open ? "open" : "closed"}
      aria-expanded={sub?.open ?? false}
      onClick={() => sub?.toggle()}
      className={cn(
        "flex w-full cursor-default items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm outline-hidden select-none active:bg-accent active:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon
        className={cn("ml-auto size-4 transition-transform", sub?.open && "rotate-90")}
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
  DrawerContent,
  DrawerMenuItem,
  DrawerMenuSeparator,
  DrawerMenuSub,
  DrawerMenuSubContent,
  DrawerMenuSubTrigger,
  DrawerTrigger,
  useDrawer,
}
