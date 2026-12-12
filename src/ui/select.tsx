import * as React from "react"
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react"
import { Select as SelectPrimitive } from "radix-ui"

import { useNarrow } from "@/hooks/useMediaQuery"
import { cn } from "@/lib/utils"
import { Drawer, DrawerContent, DrawerTrigger } from "@/ui/drawer"

interface SelectDrawerContextValue {
  value: string | undefined
  disabled?: boolean
  labels: Map<string, React.ReactNode>
  pick: (value: string) => void
}

const SelectDrawerContext = React.createContext<SelectDrawerContextValue | null>(null)

/** Collects `SelectItem` value → label pairs from the JSX tree so `SelectValue` renders before the drawer opens. */
function collectSelectLabels(nodes: React.ReactNode, map: Map<string, React.ReactNode>): void {
  React.Children.forEach(nodes, (child) => {
    if (!React.isValidElement<{ value?: unknown; children?: React.ReactNode }>(child)) return
    if (child.type === SelectItem && typeof child.props.value === "string") {
      map.set(child.props.value, child.props.children)
      return
    }
    if (child.props.children !== undefined) {
      collectSelectLabels(child.props.children, map)
    }
  })
}

function Select({
  value: controlledValue,
  defaultValue,
  onValueChange,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  disabled,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Root>) {
  const narrow = useNarrow()
  const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue)
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)

  const value = controlledValue ?? uncontrolledValue
  const open = controlledOpen ?? uncontrolledOpen

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange],
  )

  const pick = React.useCallback(
    (next: string) => {
      if (controlledValue === undefined) setUncontrolledValue(next)
      onValueChange?.(next)
      setOpen(false)
    },
    [controlledValue, onValueChange, setOpen],
  )

  const labels = React.useMemo(() => {
    const map = new Map<string, React.ReactNode>()
    if (narrow) collectSelectLabels(children, map)
    return map
  }, [narrow, children])

  const ctx = React.useMemo(
    () => ({ value, disabled, labels, pick }),
    [value, disabled, labels, pick],
  )

  if (narrow) {
    return (
      <SelectDrawerContext.Provider value={ctx}>
        <Drawer open={open} onOpenChange={setOpen}>
          {children}
        </Drawer>
      </SelectDrawerContext.Provider>
    )
  }

  return (
    <SelectDrawerContext.Provider value={null}>
      <SelectPrimitive.Root
        data-slot="select"
        value={controlledValue}
        defaultValue={defaultValue}
        onValueChange={onValueChange}
        open={controlledOpen}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
        disabled={disabled}
        {...props}
      >
        {children}
      </SelectPrimitive.Root>
    </SelectDrawerContext.Provider>
  )
}

function SelectValue({
  placeholder,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Value>) {
  const drawer = React.useContext(SelectDrawerContext)
  if (drawer !== null) {
    const label = drawer.value !== undefined ? drawer.labels.get(drawer.value) : undefined
    return (
      <span data-slot="select-value" className="flex items-center gap-2 truncate">
        {children ?? label ?? placeholder ?? ""}
      </span>
    )
  }
  return (
    <SelectPrimitive.Value
      data-slot="select-value"
      placeholder={placeholder}
      {...props}
    >
      {children}
    </SelectPrimitive.Value>
  )
}

function SelectTrigger({
  className,
  size = "default",
  disabled,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & {
  size?: "sm" | "default"
}) {
  const drawer = React.useContext(SelectDrawerContext)
  const triggerClassName = cn(
    "flex w-fit items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 py-2 text-sm whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[placeholder]:text-muted-foreground data-[size=default]:h-9 data-[size=sm]:h-8 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
    className,
  )

  if (drawer !== null) {
    const isDisabled = disabled ?? drawer.disabled
    return (
      <DrawerTrigger asChild disabled={isDisabled}>
        <button
          type="button"
          role="combobox"
          disabled={isDisabled}
          data-slot="select-trigger"
          data-size={size}
          className={triggerClassName}
          {...(props as React.ComponentProps<"button">)}
        >
          {children}
          <ChevronDownIcon className="size-[17px] opacity-50" aria-hidden />
        </button>
      </DrawerTrigger>
    )
  }

  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={size}
      disabled={disabled}
      className={triggerClassName}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDownIcon className="size-[17px] opacity-50" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
}

function SelectContent({
  className,
  children,
  position = "item-aligned",
  align = "center",
  alignOffset,
  side,
  sideOffset,
  avoidCollisions,
  collisionBoundary,
  collisionPadding,
  arrowPadding,
  sticky,
  hideWhenDetached,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content>) {
  const drawer = React.useContext(SelectDrawerContext)
  if (drawer !== null) {
    return (
      <DrawerContent className={cn("p-2", className)} {...props}>
        <div role="listbox" className="flex flex-col gap-0.5">
          {children}
        </div>
      </DrawerContent>
    )
  }
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        data-slot="select-content"
        className={cn(
          "relative z-50 max-h-(--radix-select-content-available-height) min-w-[8rem] origin-(--radix-select-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border bg-popover text-popover-foreground shadow-md data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          position === "popper" &&
            "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
          className
        )}
        position={position}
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
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          className={cn(
            "p-1",
            position === "popper" &&
              "h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)] scroll-my-1"
          )}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  )
}

function SelectItem({
  className,
  children,
  value,
  disabled,
  textValue,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item>) {
  const drawer = React.useContext(SelectDrawerContext)
  if (drawer !== null) {
    const selected = drawer.value === value
    return (
      <button
        type="button"
        role="option"
        aria-selected={selected}
        disabled={disabled}
        data-slot="select-item"
        data-state={selected ? "checked" : "unchecked"}
        onClick={() => {
          if (!disabled) drawer.pick(value)
        }}
        className={cn(
          "relative flex w-full cursor-default items-center gap-2.5 rounded-lg py-2.5 pr-9 pl-3 text-left text-sm outline-hidden select-none active:bg-accent active:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
          selected && "bg-accent/60 font-medium",
          className,
        )}
        {...(props as React.ComponentProps<"button">)}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
        {selected && (
          <span
            data-slot="select-item-indicator"
            className="absolute right-3 flex size-4 items-center justify-center"
          >
            <CheckIcon className="size-[17px]" aria-hidden />
          </span>
        )}
      </button>
    )
  }
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      value={value}
      disabled={disabled}
      textValue={textValue}
      className={cn(
        "relative flex w-full cursor-default items-center gap-2 rounded-md py-2 pr-8 pl-2.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className
      )}
      {...props}
    >
      <span
        data-slot="select-item-indicator"
        className="absolute right-2 flex size-3.5 items-center justify-center"
      >
        <SelectPrimitive.ItemIndicator>
          <CheckIcon className="size-[17px]" />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  )
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      {...props}
    >
      <ChevronUpIcon className="size-[17px]" />
    </SelectPrimitive.ScrollUpButton>
  )
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      {...props}
    >
      <ChevronDownIcon className="size-[17px]" />
    </SelectPrimitive.ScrollDownButton>
  )
}

export {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
}
