import * as React from "react"
import { AlertDialog as AlertDialogPrimitive } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { cn } from "@/lib/utils"
import { Button } from "@/ui/button"
import { ModalContent } from "@/ui/dialog"
import { SheetRoot } from "@/ui/drawer"
import { part } from "@/ui/part"

function AlertDialog(props: React.ComponentProps<typeof AlertDialogPrimitive.Root>) {
  const narrow = useNarrow()
  return <SheetRoot primitive={AlertDialogPrimitive} data-slot="alert-dialog" closesOnBack={narrow} {...props} />
}

function AlertDialogContent({
  size = "default",
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Content> & {
  size?: "default" | "sm"
}) {
  return (
    <ModalContent
      primitive={AlertDialogPrimitive}
      slot="alert-dialog"
      sheet={useNarrow()}
      data-size={size}
      boxClassName="data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-lg"
      {...props}
    />
  )
}

const AlertDialogHeader = part(
  "div",
  "alert-dialog-header",
  "grid grid-rows-[auto_1fr] place-items-center gap-1.5 text-center sm:group-data-[size=default]/alert-dialog-content:place-items-start sm:group-data-[size=default]/alert-dialog-content:text-left",
)

const AlertDialogFooter = part(
  "div",
  "alert-dialog-footer",
  "flex flex-col-reverse gap-2 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end",
)

const AlertDialogTitle = part(
  AlertDialogPrimitive.Title,
  "alert-dialog-title",
  "text-lg font-semibold",
)

const AlertDialogDescription = part(
  AlertDialogPrimitive.Description,
  "alert-dialog-description",
  "text-sm text-muted-foreground",
)

function AlertDialogAction({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Action> &
  Pick<React.ComponentProps<typeof Button>, "variant" | "size">) {
  return (
    <Button variant={variant} size={size} asChild>
      <AlertDialogPrimitive.Action
        data-slot="alert-dialog-action"
        className={cn(className)}
        {...props}
      />
    </Button>
  )
}

function AlertDialogCancel({
  className,
  variant = "outline",
  size = "default",
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Cancel> &
  Pick<React.ComponentProps<typeof Button>, "variant" | "size">) {
  return (
    <Button variant={variant} size={size} asChild>
      <AlertDialogPrimitive.Cancel
        data-slot="alert-dialog-cancel"
        className={cn(className)}
        {...props}
      />
    </Button>
  )
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
}
