import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { PairingScreen } from "@/pairing/PairingScreen";
import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import { connectSavedHost, startRuntime } from "@/runtime/boot";
import { useHosts, type SavedHost } from "@/runtime/hosts";
import { useAppStore } from "@/runtime/store";
import { applyTheme, themeSetting } from "@/settings/settings.logic";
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
  const hosts = useHosts((state) => state.hosts);
  const settings = useAppStore((state) => state.settings);

  const isWeb = platform !== null && platform.kind !== "desktop";
  // The hosted web build is gated until at least one desktop host is paired.
  const gated = isWeb && hosts.length === 0;

  // Apply synced theme immediately whenever settings arrive from any connected host.
  useEffect(() => {
    if (settings === null) return;
    applyTheme(themeSetting(settings));
  }, [settings]);

  useEffect(() => {
    // When any host updates settings (including synced skills), keep React Query caches in step.
    let previous = useAppStore.getState().environments;
    return useAppStore.subscribe((state) => {
      if (state.environments !== previous) {
        const settingsChanged = Object.keys(state.environments).some(
          (id) => state.environments[id]?.settings !== previous[id]?.settings,
        );
        previous = state.environments;
        if (settingsChanged) {
          void queryClient.invalidateQueries({ queryKey: ["skills", "list"] });
        }
      }
    });
  }, []);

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

  const onPaired = (host: SavedHost) => {
    useHosts.getState().addHost(host);
    connectSavedHost(host);
  };

  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <PlatformProvider platform={platform}>
          <TooltipProvider delayDuration={200}>
            {platform === null ? (
              <div className="h-full bg-background" />
            ) : gated ? (
              <PairingScreen onPaired={onPaired} />
            ) : (
              <Shell />
            )}
            <Toaster position="bottom-right" />
          </TooltipProvider>
        </PlatformProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
