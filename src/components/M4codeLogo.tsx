import { cn } from "@/lib/utils";

/**
 * Monochrome m4code mark (rounded squircle with `m4`, echoing the app icon) styled to match Lucide trace icons.
 */
export function M4codeLogo({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("shrink-0", className)}
    >
      <rect x="2.25" y="2.25" width="19.5" height="19.5" rx="5" />
      <path d="M6 15.2V9.8" />
      <path d="M6 11.4a1.55 1.55 0 0 1 3.1 0v3.8" />
      <path d="M9.1 11.4a1.55 1.55 0 0 1 3.1 0v3.8" />
      <path d="M17.3 15.2V8.8l-3 4.5h3.8" />
    </svg>
  );
}
