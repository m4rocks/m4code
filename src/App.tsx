import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import { startRuntime } from "@/runtime/boot";
import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { Shell } from "@/shell/Shell";
import { Toaster } from "@/ui/sonner";
import { TooltipProvider } from "@/ui/tooltip";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: false },
  },
});

export function App() {
  const [platform, setPlatform] = useState<Platform | null>(null);

  useEffect(() => {
    let cancelled = false;
    startRuntime()
      .then((runtime) => {
        if (!cancelled) setPlatform(runtime.platform);
      })
      .catch((error: unknown) => {
        console.error("cannot start the host connection", error);
        toast.error("Cannot reach the host", { description: String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <PlatformProvider platform={platform}>
          <TooltipProvider delayDuration={200}>
            <Shell />
            <Toaster position="bottom-right" />
          </TooltipProvider>
        </PlatformProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
