import { useThemeMode } from "@/hooks/useThemeMode";

/**
 * The theme the window is actually drawn in: `data-theme` when it names one, the system otherwise. Monaco and the
 * diff renderer cannot read Tailwind classes, so they share the app's single theme observer.
 */
export function useResolvedTheme(): "dark" | "light" {
  return useThemeMode();
}
