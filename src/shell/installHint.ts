import { toast } from "sonner";

import { isInstalledApp, isIos } from "@/lib/pwa";
import { writeStored } from "@/lib/storage";
import { getInitialPlatform } from "@/platform";
import { useHosts } from "@/runtime/hosts";
import { useAppStore } from "@/runtime/store";

/**
 * Offers a phone's browser tab the installed app once: Home Screen notifications, the badge and a full screen are only
 * the installed app's. Android says so with `beforeinstallprompt`, held here until the offer is shown; iOS has no such
 * event, so it is told where Safari keeps the button. The offer waits for a connected desktop: a first-time visitor
 * pairs before being asked to install.
 */

const SEEN_KEY = "m4code.installHint";

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
}

let deferred: InstallPromptEvent | null = null;

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferred = event as InstallPromptEvent;
  });
}

function seen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) !== null;
  } catch {
    // Where nothing can be kept the offer would come back every time, so it never comes.
    return true;
  }
}

const markSeen = () => writeStored(SEEN_KEY, String(Date.now()));

/**
 * Whether the offer may show yet: a host is connected, and the pairing screen is not the way in. On the web the
 * pairing screen owns the first run (no desktop saved yet), so the offer waits for both; the desktop window has
 * its own host either way.
 */
function ready(): boolean {
  if (getInitialPlatform() !== null && useHosts.getState().hosts.length === 0) return false;
  return Object.values(useAppStore.getState().environments).some((environment) => environment.status === "open");
}

/**
 * Shows the offer once this tab is on a phone, not the installed app, and has never been offered it, deferring
 * until a host is connected. Returns the cleanup that cancels an offer still waiting.
 */
export function offerInstall(): () => void {
  if (isInstalledApp() || seen() || !matchMedia("(pointer: coarse)").matches) return () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const show = () => {
    // Chrome decides late whether the app is installable; the offer waits for the page to settle.
    timer = setTimeout(() => {
      if (seen()) return;
      if (deferred !== null) {
        const event = deferred;
        markSeen();
        toast("Install m4code", {
          description: "Open it from your home screen, full screen, with notifications.",
          duration: 15_000,
          action: { label: "Install", onClick: () => void event.prompt().catch(() => undefined) },
        });
      } else if (isIos()) {
        markSeen();
        toast("Add m4code to your Home Screen", {
          description: "Tap Share, then Add to Home Screen, for a full-screen app with notifications.",
          // Short, and dismissible with one tap, so it never sits over the connection banner or the top toolbar.
          duration: 8_000,
          closeButton: true,
          action: { label: "Dismiss", onClick: () => undefined },
        });
      }
    }, 4000);
  };
  if (ready()) {
    show();
    return () => clearTimeout(timer);
  }
  let stop: () => void = () => undefined;
  const check = () => {
    if (!ready()) return;
    stop();
    show();
  };
  const unsubscribeApp = useAppStore.subscribe(check);
  const unsubscribeHosts = useHosts.subscribe(check);
  stop = () => {
    unsubscribeApp();
    unsubscribeHosts();
  };
  return () => {
    stop();
    clearTimeout(timer);
  };
}
