import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { isInstalledApp, isIos } from "@/lib/pwa";
import { usePlatform } from "@/platform/usePlatform";
import { disablePush, enablePush, pushState, type PushState } from "@/runtime/push";
import { useAppStore } from "@/runtime/store";

import { FlagRow, ScopeBadge, SettingsSection, SwitchRow } from "./rows";
import { sharedSettingsAvailable } from "./settings.logic";

function pushDescription(state: PushState): string {
  switch (state) {
    case "unsupported":
      // iOS offers notifications only to the app added to the Home Screen, never to a Safari tab.
      return isIos() && !isInstalledApp()
        ? "Add m4code to your Home Screen from Safari's Share menu, then turn this on there."
        : "This browser cannot show notifications.";
    case "denied":
      return "Notifications are blocked for this site in the browser's settings.";
    default:
      return "Hear about your sessions on this device, even while the app is closed.";
  }
}

/** Whether this browser hears the notices below, asked for in answer to the tap iOS requires. */
function ThisDeviceRow({ onChange }: { onChange: () => void }) {
  const [state, setState] = useState(pushState);
  const [busy, setBusy] = useState(false);

  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      await (on ? enablePush() : disablePush());
    } catch (error) {
      toast.error(on ? "Could not turn on notifications" : "Could not turn off notifications", {
        description: messageOf(error),
      });
    } finally {
      setState(pushState());
      onChange();
      setBusy(false);
    }
  };

  return (
    <SwitchRow
      label="This device"
      name="Notifications on this device"
      description={pushDescription(state)}
      checked={state === "on"}
      disabled={busy || state === "unsupported" || state === "denied"}
      onChange={(next) => void toggle(next)}
    />
  );
}

const NOTICES = [
  { path: "notify_finished", label: "A session finishes", description: "A turn ended and nothing is waiting on you." },
  { path: "notify_needs_you", label: "A session needs you", description: "The agent asked a question or wants a tool approved." },
  { path: "notify_failed", label: "A session fails", description: "A turn ended with an error." },
  { path: "notify_limited", label: "A usage limit runs out", description: "The window is spent and the session stops until it resets." },
];

/**
 * The notices the host sends, one switch each: every row here is read by the host (`host/core/notify.ts`), so nothing on this
 * page is decoration. Usage-limit policies and running-session limit nudges live on Sessions. A browser also says
 * whether it hears them at all (`runtime/push`).
 */
export function NotificationsSection() {
  const settings = useAppStore((state) => state.settings);
  const environments = useAppStore((state) => state.environments);
  const envCount = Object.keys(environments).length;
  const noticesDisabled = !sharedSettingsAvailable(Object.values(environments));
  const platform = usePlatform();
  const showLocalPush = platform !== null && platform.kind !== "desktop";
  // Heard nowhere here until this browser is allowed to: the switches under it say so rather than look in force.
  const [heard, setHeard] = useState(() => pushState() === "on");
  const silent = showLocalPush && !heard;

  return (
    <div>
      {showLocalPush ? (
        <SettingsSection
          title="On this device"
          action={<ScopeBadge title="Only affects notifications in this browser" />}
        >
          <ThisDeviceRow onChange={() => setHeard(pushState() === "on")} />
        </SettingsSection>
      ) : null}
      <SettingsSection
        title="What to hear about"
        footnote={
          silent
            ? "Notifications are off on this device. Your preferences are still saved."
            : showLocalPush
              ? "These apply to every device that has notifications on."
              : undefined
        }
        action={showLocalPush && envCount > 1 ? <ScopeBadge synced={envCount} /> : undefined}
      >
        <div>
          {NOTICES.map((notice) => (
            <FlagRow key={notice.path} settings={settings} {...notice} disabled={noticesDisabled} />
          ))}
        </div>
      </SettingsSection>
    </div>
  );
}
