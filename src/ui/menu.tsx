import * as React from "react"
import { ChevronRightIcon } from "lucide-react"
import { DropdownMenu as DropdownMenuPrimitive, type ContextMenu as ContextMenuPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import {
  DrawerContent,
  DrawerMenuItem,
  DrawerMenuSeparator,
  DrawerMenuSub,
  DrawerMenuSubContent,
  DrawerMenuSubTrigger,
} from "@/ui/drawer"
import { popupClassName, withoutPlacement } from "@/ui/popup"

/**
 * What a `DropdownMenu` and a `ContextMenu` have in common, which is all but how they open: the menu and what is in it,
 * on the Radix menu the root names, or in the bottom drawer on a narrow window.
 */

export interface MenuKind {
  primitive: Pick<
    typeof DropdownMenuPrimitive | typeof ContextMenuPrimitive,
    "Portal" | "Content" | "Item" | "Separator" | "Sub" | "SubTrigger" | "SubContent"
  >
  /** Names the parts: `<slot>-content`, `<slot>-item` and so on. */
  slot: string
  chevronClassName: string
  /** The menu is a bottom drawer. */
  narrow: boolean
}

export const MenuContext = React.createContext<MenuKind>({
  primitive: DropdownMenuPrimitive,
  slot: "dropdown-menu",
  chevronClassName: "ml-auto size-[17px]",
  narrow: false,
})

export function MenuContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  const { primitive: Primitive, slot, narrow } = React.useContext(MenuContext)
  if (narrow) {
    return (
      <DrawerContent className={cn("p-2", className)} {...withoutPlacement(props)}>
        <div role="menu" className="flex flex-col gap-0.5">
          {children}
        </div>
      </DrawerContent>
    )
  }
  return (
    <Primitive.Portal>
      <Primitive.Content
        data-slot={`${slot}-content`}
        className={cn(
          popupClassName,
          "max-h-(--radix-popper-available-height) min-w-[8rem] overflow-x-hidden overflow-y-auto p-1",
          className
        )}
        {...props}
      >
        {children}
      </Primitive.Content>
    </Primitive.Portal>
  )
}

export function MenuItem({
  className,
  variant = "default",
  textValue,
  asChild,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  variant?: "default" | "destructive"
}) {
  const { primitive: Primitive, slot, narrow } = React.useContext(MenuContext)
  if (narrow) {
    return (
      <DrawerMenuItem
        variant={variant}
        className={className}
        {...(props as React.ComponentProps<typeof DrawerMenuItem>)}
      />
    )
  }
  return (
    <Primitive.Item
      data-slot={`${slot}-item`}
      data-variant={variant}
      textValue={textValue}
      asChild={asChild}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-md px-2.5 py-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:*:[svg]:text-destructive!",
        className
      )}
      {...props}
    />
  )
}

export function MenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  const { primitive: Primitive, slot, narrow } = React.useContext(MenuContext)
  if (narrow) {
    return <DrawerMenuSeparator className={className} {...props} />
  }
  return (
    <Primitive.Separator
      data-slot={`${slot}-separator`}
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

export function MenuSub({ children }: { children?: React.ReactNode }) {
  const { primitive: Primitive, slot, narrow } = React.useContext(MenuContext)
  if (narrow) {
    return <DrawerMenuSub>{children}</DrawerMenuSub>
  }
  return <Primitive.Sub data-slot={`${slot}-sub`}>{children}</Primitive.Sub>
}

export function MenuSubTrigger({
  className,
  children,
  textValue,
  asChild,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger>) {
  const { primitive: Primitive, slot, chevronClassName, narrow } = React.useContext(MenuContext)
  if (narrow) {
    return (
      <DrawerMenuSubTrigger className={className} {...(props as React.ComponentProps<"button">)}>
        {children}
      </DrawerMenuSubTrigger>
    )
  }
  return (
    <Primitive.SubTrigger
      data-slot={`${slot}-sub-trigger`}
      textValue={textValue}
      asChild={asChild}
      className={cn(
        "flex cursor-default items-center gap-2 rounded-md px-2.5 py-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className={chevronClassName} />
    </Primitive.SubTrigger>
  )
}

export function MenuSubContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  const { primitive: Primitive, slot, narrow } = React.useContext(MenuContext)
  if (narrow) {
    return <DrawerMenuSubContent className={className}>{children}</DrawerMenuSubContent>
  }
  return (
    <Primitive.SubContent
      data-slot={`${slot}-sub-content`}
      className={cn(popupClassName, "min-w-[8rem] overflow-hidden p-1", className)}
      {...props}
    >
      {children}
    </Primitive.SubContent>
  )
}
