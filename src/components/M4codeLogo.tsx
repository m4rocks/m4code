import { cn } from "@/lib/utils";

/**
 * Monochrome `<m4/>` mark matching the app icon and Lucide trace icons (`currentColor`).
 */
export function M4codeLogo({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ width: 21, height: 16 }}
      className={cn("shrink-0", className)}
    >
      <path d="M5 7 1.4 12 5 17" />
      <path d="M8.2 17V9.4" />
      <path d="M8.2 11.5a2 2 0 0 1 4 0V17" />
      <path d="M12.2 11.5a2 2 0 0 1 4 0V17" />
      <path d="M22 17V7l-3.7 6.8h4.8" />
      <path d="M26.5 7 24.3 17" />
      <path d="M27.3 7 30.8 12l-3.5 5" />
    </svg>
  );
}
