import * as React from "react"
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { cn } from "@/lib/utils"
import { Drawer, DrawerTrigger } from "@/ui/drawer"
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
  primitive: DropdownMenuPrimitive,
  slot: "dropdown-menu",
  chevronClassName: "ml-auto size-[17px]",
  narrow: false,
}
const NARROW: MenuKind = { ...WIDE, narrow: true }

function DropdownMenu(props: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  const narrow = useNarrow()
  return (
    <MenuContext.Provider value={narrow ? NARROW : WIDE}>
      {narrow ? <Drawer {...props} /> : <DropdownMenuPrimitive.Root data-slot="dropdown-menu" {...props} />}
    </MenuContext.Provider>
  )
}

function DropdownMenuTrigger(props: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  const { narrow } = React.useContext(MenuContext)
  const Trigger = narrow ? DrawerTrigger : DropdownMenuPrimitive.Trigger
  return <Trigger data-slot="dropdown-menu-trigger" {...props} />
}

function DropdownMenuContent({ className, ...props }: React.ComponentProps<typeof MenuContent>) {
  return <MenuContent sideOffset={4} className={cn("scroll-thumb", className)} {...props} />
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  MenuItem as DropdownMenuItem,
  MenuSeparator as DropdownMenuSeparator,
  MenuSub as DropdownMenuSub,
  MenuSubTrigger as DropdownMenuSubTrigger,
  MenuSubContent as DropdownMenuSubContent,
}
