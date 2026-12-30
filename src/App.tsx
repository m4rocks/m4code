import { lazy, Suspense, useEffect, useState } from "react";

import { useNarrow } from "@/hooks/useMediaQuery";
import { dropSearchParams } from "@/lib/url";
import { hasKeys } from "@/lib/utils";
import { getInitialPlatform, type Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import { connectSavedHost, startRuntime } from "@/runtime/boot";
import { displayHostAddress, normalizeHostUrl, readHostedPairingParams, useHosts, type SavedHost } from "@/runtime/hosts";
import { useAppStore } from "@/runtime/store";
import { applyTheme, settingFlag, themeSetting } from "@/settings/settings.logic";
import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { Shell } from "@/shell/Shell";
import { Toaster } from "@/ui/sonner";

// Alternate full-screen routes loaded only when needed so they stay out of the main app path.
const SetupWizard = lazy(() => import("@/setup/SetupWizard").then((m) => ({ default: m.SetupWizardPage })));
const PairingScreen = lazy(() => import("@/pairing/PairingScreen").then((m) => ({ default: m.PairingScreen })));

export function App() {
  const [platform, setPlatform] = useState<Platform | null>(() => getInitialPlatform());
  const [setupDismissed, setSetupDismissed] = useState(false);
  const narrow = useNarrow();
  const hosts = useHosts((state) => state.hosts);
  const settings = useAppStore((state) => state.settings);
  const hasThreads = useAppStore((state) => hasKeys(state.threads));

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
        !hasThreads));

  // Apply synced theme immediately whenever settings arrive from any connected host.
  useEffect(() => {
    if (settings === null) return;
    applyTheme(themeSetting(settings));
  }, [settings]);

  useEffect(() => {
    let cancelled = false;
    if (hosts.length === 0 && !("m4code" in window)) void import("@/pairing/PairingScreen");
    startRuntime()
      .then((runtime) => {
        if (!cancelled) setPlatform(runtime.platform);
      })
      .catch((error: unknown) => {
        console.error("cannot start the host connection", error);
        void import("sonner").then(({ toast }) => toast.error("Cannot reach the host", { description: String(error) }));
      });
    return () => {
      cancelled = true;
    };
    // Run once at app boot; host list changes later mount Shell directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPaired = (host: SavedHost) => {
    useHosts.getState().addHost(host);
    useHosts.getState().pairedByHand(host.id);
    connectSavedHost(host);
    setPairingLink(false);
  };

  const onSetupComplete = () => {
    setSetupDismissed(true);
    if (settings !== null) {
      void import("@/settings/writer").then(({ writeSetting }) => writeSetting("client.setupDone", true));
    }
    if (forceSetup) {
      try {
        dropSearchParams(["setup"]);
      } catch {
        // Ignore restricted history environments.
      }
    }
  };

  return (
    <ErrorBoundary>
      <PlatformProvider platform={platform}>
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
          <Suspense fallback={<div id="boot"><img src="/icon.png" alt="" /></div>}>
            <PairingScreen savedHosts={hosts} onSelectSaved={() => setPairingLink(false)} onPaired={onPaired} />
          </Suspense>
        ) : (
          <Shell />
        )}
        {/* On a phone a notice drops in under the top bar, clear of the composer and the home indicator. */}
        <Toaster
          position={narrow ? "top-center" : "bottom-right"}
          mobileOffset={{ top: "calc(env(safe-area-inset-top) + var(--topbar-h))" }}
        />
        {/* iOS PWA status bar colour source. WebKit samples the top edge at y=4px and reads the declared
            background-color of the topmost fixed element over 10px tall. In PWA mode with status bar style
            "default", env(safe-area-inset-top) is 0, so a strip sized only to the inset collapses to zero
            height and is skipped; Sonner's toaster (z-index 999999999) then wins the sample during toast
            animations, and the viewport-sized Shell caches the wrong colour. This outer div is always at
            least 11px tall and sits above Sonner, so it always wins the sample. background-clip: text with
            no text paints nothing, keeping it invisible; the inner div paints the visible strip at the real
            inset: the page on a phone, the ground on a tablet. */}
        <div
          aria-hidden
          className="pointer-events-none fixed inset-x-0 top-0 z-[1000000000] h-[max(11px,env(safe-area-inset-top))] bg-background [background-clip:text] md:bg-sidebar"
          style={{ transform: "translate3d(0, var(--vv-top, 0px), 0)" }}
        >
          <div className="h-[env(safe-area-inset-top)] bg-background md:bg-sidebar" />
        </div>
      </PlatformProvider>
    </ErrorBoundary>
  );
}
