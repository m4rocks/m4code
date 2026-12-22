import * as React from "react"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { cn } from "@/lib/utils"
import { backdropClassName } from "@/ui/backdrop"
import { SheetContent, SheetRoot, type ModalPrimitive } from "@/ui/drawer"

function Dialog({
  ownHistory = false,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root> & {
  /** It keeps its own history entries (Settings has pages to go back through), so back is not simply "close". */
  ownHistory?: boolean
}) {
  const narrow = useNarrow()
  return <SheetRoot primitive={DialogPrimitive} data-slot="dialog" closesOnBack={narrow && !ownHistory} {...props} />
}

/** The content of a dialog or an alert dialog: a box in the middle of the window, or a bottom sheet with `sheet`. */
export function ModalContent({
  primitive: Primitive,
  slot,
  sheet,
  className,
  boxClassName,
  close,
  children,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  primitive: ModalPrimitive
  slot: string
  sheet: boolean
  /** Only for the box in the middle of the window. */
  boxClassName: string
  close?: React.ReactNode
}) {
  if (sheet) {
    return (
      <SheetContent
        primitive={Primitive}
        slot={slot}
        data-drawer="true"
        className={cn("bg-background", `group/${slot}-content`)}
        bodyClassName={cn("relative grid gap-4 p-6 pt-3", className)}
        footing={close}
        {...props}
      >
        {children}
      </SheetContent>
    )
  }

  return (
    <Primitive.Portal data-slot={`${slot}-portal`}>
      <Primitive.Overlay data-slot={`${slot}-overlay`} className={cn("fixed inset-0 z-50", backdropClassName)} />
      <Primitive.Content
        data-slot={`${slot}-content`}
        className={cn(
          `group/${slot}-content`,
          "fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-lg bg-background p-6 shadow-xl ring-1 ring-foreground/10 duration-200 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          boxClassName,
          className
        )}
        {...props}
      >
        {children}
        {close}
      </Primitive.Content>
    </Primitive.Portal>
  )
}

function DialogContent({
  showCloseButton = true,
  mobileDrawer = true,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /** Render as a bottom drawer on narrow/mobile viewports. Set false for full-screen mobile sheets. */
  mobileDrawer?: boolean
}) {
  const sheet = useNarrow() && mobileDrawer
  return (
    <ModalContent
      primitive={DialogPrimitive}
      slot="dialog"
      sheet={sheet}
      boxClassName="outline-none sm:max-w-lg"
      close={
        showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className={cn(
              "absolute inline-flex items-center justify-center rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
              sheet ? "top-3 right-3" : "top-4 right-4",
            )}
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )
      }
      {...props}
    />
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

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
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
