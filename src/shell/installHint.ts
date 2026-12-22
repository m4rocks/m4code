import { toast } from "sonner";

import { isInstalledApp, isIos } from "@/lib/pwa";
import { writeStored } from "@/lib/storage";

/**
 * Offers a phone's browser tab the installed app once: Home Screen notifications, the badge and a full screen are only
 * the installed app's. Android says so with `beforeinstallprompt`, held here until the offer is shown; iOS has no such
 * event, so it is told where Safari keeps the button.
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

/** Shows the offer if this tab is on a phone, not the installed app, and has never been offered it. */
export function offerInstall(): void {
  if (isInstalledApp() || seen() || !matchMedia("(pointer: coarse)").matches) return;
  // Chrome decides late whether the app is installable; the offer waits for the page to settle.
  window.setTimeout(() => {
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
        duration: 15_000,
      });
    }
  }, 4000);
}
