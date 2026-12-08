import { createContext, useContext, type ReactNode } from "react";

import type { Platform } from "@/platform";

/** The resolved platform, handed to the tree once at startup. Null until the runtime has started. */
export const PlatformContext = createContext<Platform | null>(null);

export function PlatformProvider({ platform, children }: { platform: Platform | null; children: ReactNode }) {
  return <PlatformContext.Provider value={platform}>{children}</PlatformContext.Provider>;
}

export function usePlatform(): Platform | null {
  return useContext(PlatformContext);
}
