import { Collapsible as CollapsiblePrimitive } from "radix-ui"
import { part } from "@/ui/part"

const Collapsible = part(CollapsiblePrimitive.Root, "collapsible")

const CollapsibleTrigger = part(CollapsiblePrimitive.CollapsibleTrigger, "collapsible-trigger")

const CollapsibleContent = part(CollapsiblePrimitive.CollapsibleContent, "collapsible-content")

export { Collapsible, CollapsibleTrigger, CollapsibleContent }
