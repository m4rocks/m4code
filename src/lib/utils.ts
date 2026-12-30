import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// `theme.css` defines these, so a component given an animation of its own drops the one it came with.
const twMerge = extendTailwindMerge({ extend: { theme: { animate: ["in", "out", "accordion-down", "accordion-up", "shelf-open", "shelf-close"] } } });

/** Merges class names, letting later Tailwind classes win. */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** `record` with `id` gone. */
export function without<T>(record: Record<string, T>, id: string): Record<string, T> {
  const { [id]: _, ...rest } = record;
  return rest;
}
