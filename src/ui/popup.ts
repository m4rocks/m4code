/** The surface of anything that opens beside its trigger (a menu, a popover, a list of choices), and how it comes and goes. */
// It grows from the point it opened at and never slides over it: the press that opens a menu may not be let go yet, and
// an item passing under the pointer would take the release as a choice.
export const popupClassName =
  "z-50 origin-(--radix-popper-transform-origin) rounded-lg bg-popover text-popover-foreground shadow-xl ring-1 ring-foreground/10 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"

const PLACEMENT = [
  "side",
  "sideOffset",
  "align",
  "alignOffset",
  "avoidCollisions",
  "collisionBoundary",
  "collisionPadding",
  "arrowPadding",
  "sticky",
  "hideWhenDetached",
  "loop",
  "position",
] as const

/** A popup's props without where it sits beside its trigger, which means nothing to a drawer and would reach the DOM. */
export function withoutPlacement<P extends object>(props: P): Omit<P, (typeof PLACEMENT)[number]> {
  const rest: Partial<Record<string, unknown>> = { ...props }
  for (const name of PLACEMENT) delete rest[name]
  return rest as Omit<P, (typeof PLACEMENT)[number]>
}
