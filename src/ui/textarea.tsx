import { part } from "@/ui/part"

const Textarea = part(
  "textarea",
  "textarea",
  "flex field-sizing-content min-h-16 w-full rounded-md bg-input/40 px-3 py-2 text-base transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:aria-invalid:ring-destructive/40",
)

export { Textarea }
