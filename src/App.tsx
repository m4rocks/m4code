import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState } from "react";
import { toast } from "sonner";

import { useNarrow } from "@/hooks/useMediaQuery";
import { PairingScreen } from "@/pairing/PairingScreen";
import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import { connectSavedHost, startRuntime } from "@/runtime/boot";
import { displayHostAddress, normalizeHostUrl, readHostedPairingParams, useHosts, type SavedHost } from "@/runtime/hosts";
import { useAppStore } from "@/runtime/store";
import { applyTheme, settingFlag, themeSetting } from "@/settings/settings.logic";
import { writeSetting } from "@/settings/writer";
import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { Shell } from "@/shell/Shell";
import { Toaster } from "@/ui/sonner";
import { TooltipProvider } from "@/ui/tooltip";

// The first-run wizard only a new desktop sees, kept out of what every launch loads.
const SetupWizard = lazy(() => import("@/setup/SetupWizard").then((m) => ({ default: m.SetupWizard })));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: false },
  },
});

export function App() {
  const [platform, setPlatform] = useState<Platform | null>(null);
  const [setupDismissed, setSetupDismissed] = useState(false);
  const narrow = useNarrow();
  const hosts = useHosts((state) => state.hosts);
  const settings = useAppStore((state) => state.settings);
  const threadsCount = useAppStore((state) => Object.keys(state.threads).length);

  // A scanned pairing link for a desktop this browser has not saved yet, which pairs even beside saved ones.
  const [pairingLink, setPairingLink] = useState(() => {
    const params = readHostedPairingParams();
    const target = params === null ? null : normalizeHostUrl(params.host);
    if (target === null) return false;
    return !useHosts.getState().hosts.some((host) => displayHostAddress(host.url) === target.displayHost);
  });

  const isWeb = platform !== null && platform.kind !== "desktop";
  // The hosted web build is gated until at least one desktop host is paired.
  const gated = isWeb && (hosts.length === 0 || pairingLink);
  // Query flag `?setup=1` lets developers preview the setup wizard directly in the browser or desktop window.
  const forceSetup =
    typeof location !== "undefined" && new URLSearchParams(location.search).get("setup") === "1";
  const needsSetup =
    !setupDismissed &&
    (forceSetup ||
      (platform !== null &&
        platform.kind === "desktop" &&
        settings !== null &&
        !settingFlag(settings, "client.setupDone", false) &&
        threadsCount === 0));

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
    setPairingLink(false);
  };

  const onSetupComplete = () => {
    setSetupDismissed(true);
    if (settings !== null) {
      writeSetting("client.setupDone", true);
    }
    if (forceSetup) {
      try {
        const current = new URL(location.href);
        current.searchParams.delete("setup");
        const search = current.searchParams.toString();
        history.replaceState(null, "", `${current.pathname}${search ? `?${search}` : ""}${current.hash}`);
      } catch {
        // Ignore restricted history environments.
      }
    }
  };

  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <PlatformProvider platform={platform}>
          <TooltipProvider delayDuration={200}>
            {platform === null ? (
              // The splash index.html paints before any script runs, kept until the runtime has started.
              <div id="boot">
                <img src="/icon.png" alt="" />
              </div>
            ) : needsSetup ? (
              <Suspense fallback={null}>
                <SetupWizard onComplete={onSetupComplete} />
              </Suspense>
            ) : gated ? (
              <PairingScreen savedHosts={hosts} onSelectSaved={() => setPairingLink(false)} onPaired={onPaired} />
            ) : (
              <Shell />
            )}
            {/* On a phone a notice drops in under the top bar, clear of the composer and the home indicator. */}
            <Toaster
              position={narrow ? "top-center" : "bottom-right"}
              mobileOffset={{ top: "calc(env(safe-area-inset-top) + var(--topbar-h))" }}
            />
            {/* In the colour under it: the page on a phone, the ground on a tablet. iOS tints the status bar from a fixed opaque element above overlays, and blurs it otherwise; zero tall elsewhere. */}
            <div
              aria-hidden
              className="pointer-events-none fixed inset-x-0 top-0 z-[60] h-[env(safe-area-inset-top)] bg-background md:bg-sidebar"
              style={{ transform: "translate3d(0, var(--vv-top, 0px), 0)" }}
            />
          </TooltipProvider>
        </PlatformProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
