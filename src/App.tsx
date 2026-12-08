import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { PairingScreen } from "@/pairing/PairingScreen";
import { useUnpaired } from "@/pairing/usePairing";
import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import { currentRuntime, startRuntime } from "@/runtime/boot";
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
  const [hostUrl, setHostUrl] = useState<string | null>(null);
  /** Pairing happens once per page: after it succeeds the card must not come back under the shell. */
  const [paired, setPaired] = useState(false);
  const unpaired = useUnpaired(platform, hostUrl) && !paired;

  useEffect(() => {
    let cancelled = false;
    startRuntime()
      .then(async (runtime) => {
        if (cancelled) return;
        setPlatform(runtime.platform);
        // `/?token=` is spent on the first call, so ask once and keep the socket's own address for `/pair`.
        const info = await runtime.platform.connection();
        if (!cancelled) setHostUrl(info.url);
      })
      .catch((error: unknown) => {
        console.error("cannot start the host connection", error);
        toast.error("Cannot reach the host", { description: String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onPaired = () => {
    setPaired(true);
    // The socket that was refused at the handshake cannot pick up the new cookie: open a fresh one.
    currentRuntime()?.connection.connect();
  };

  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <PlatformProvider platform={platform}>
          <TooltipProvider delayDuration={200}>
            {unpaired && hostUrl !== null ? <PairingScreen url={hostUrl} onPaired={onPaired} /> : <Shell />}
            <Toaster position="bottom-right" />
          </TooltipProvider>
        </PlatformProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
