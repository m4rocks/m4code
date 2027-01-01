import { cn } from "@/lib/utils";

/**
 * Hex's mark (Hex by Anomaly, MIT, github.com/anomalyco/hex), in the colour of the text beside it. This is the menu bar
 * variant, one outline and one core: the app icon's three nested shapes blur at an icon's size.
 */
export function HexLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={cn("shrink-0", className)}>
      <path d="M12 2.5 20.23 7.25V16.75L12 21.5 3.77 16.75V7.25Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M12 7.5 15.9 9.75V14.25L12 16.5 8.1 14.25V9.75Z" fill="currentColor" />
    </svg>
  );
}
