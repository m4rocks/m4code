import * as React from "react"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { useBackCloses } from "@/lib/backEntries"
import { cn } from "@/lib/utils"
import { backdropClassName } from "@/ui/backdrop"
import { Button } from "@/ui/button"
import { DrawerHandle, drawerSurfaceClassName, useSwipeToDismiss } from "@/ui/drawer"

const DialogDismissContext = React.createContext<(() => void) | null>(null)

function Dialog({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  ownHistory = false,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root> & {
  /** It keeps its own history entries (Settings has pages to go back through), so back is not simply "close". */
  ownHistory?: boolean
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const open = controlledOpen ?? uncontrolledOpen

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange],
  )

  const dismiss = React.useCallback(() => setOpen(false), [setOpen])
  const narrow = useNarrow()
  useBackCloses(open && narrow && !ownHistory, dismiss)

  return (
    <DialogDismissContext.Provider value={dismiss}>
      <DialogPrimitive.Root
        data-slot="dialog"
        open={open}
        onOpenChange={setOpen}
        {...props}
      >
        {children}
      </DialogPrimitive.Root>
    </DialogDismissContext.Provider>
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  mobileDrawer = true,
  style,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /** Render as a bottom drawer on narrow/mobile viewports. Set false for full-screen mobile sheets. */
  mobileDrawer?: boolean
}) {
  const narrow = useNarrow()
  const dismiss = React.useContext(DialogDismissContext)
  const { dragY, handleProps } = useSwipeToDismiss(() => dismiss?.())

  if (narrow && mobileDrawer) {
    return (
      <DialogPrimitive.Portal data-slot="dialog-portal">
        <DialogPrimitive.Overlay
          data-slot="dialog-overlay"
          className={cn("fixed inset-0 z-50", backdropClassName)}
        />
        <DialogPrimitive.Content
          data-slot="dialog-content"
          data-drawer="true"
          style={{
            ...style,
            ...(dragY > 0 ? { transform: `translateY(${dragY}px)`, transition: "none" } : undefined),
          }}
          className={cn(drawerSurfaceClassName, "bg-background")}
          {...props}
        >
          <DrawerHandle dragHandleProps={handleProps} />
          <div
            className={cn(
              "relative grid min-h-0 flex-1 gap-4 overflow-x-hidden overflow-y-auto overscroll-contain p-6 pt-3",
              className,
              "w-full max-w-none max-h-none",
            )}
          >
            {children}
          </div>
          {showCloseButton && (
            <DialogPrimitive.Close
              data-slot="dialog-close"
              className="absolute top-3 right-3 inline-flex items-center justify-center rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
            >
              <XIcon />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    )
  }

  return (
    <DialogPrimitive.Portal data-slot="dialog-portal">
      <DialogPrimitive.Overlay
        data-slot="dialog-overlay"
        className={cn("fixed inset-0 z-50", backdropClassName)}
      />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        style={style}
        className={cn(
          "fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-lg bg-background p-6 shadow-xl ring-1 ring-foreground/10 duration-200 outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:max-w-lg",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="absolute top-4 right-4 inline-flex items-center justify-center rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
}
