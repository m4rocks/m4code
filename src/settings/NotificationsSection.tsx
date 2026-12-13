import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { isInstalledApp, isIos } from "@/lib/pwa";
import { usePlatform } from "@/platform/usePlatform";
import { disablePush, enablePush, pushState, type PushState } from "@/runtime/push";
import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingsSection } from "./rows";
import { settingFlag } from "./settings.logic";
import { writeSetting } from "./writer";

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
function ThisDeviceRow() {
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
      setBusy(false);
    }
  };

  return (
    <SettingRow
      label="This device"
      description={pushDescription(state)}
      control={
        <Switch
          aria-label="Notifications on this device"
          checked={state === "on"}
          disabled={busy || state === "unsupported" || state === "denied"}
          onCheckedChange={(next) => void toggle(next)}
        />
      }
    />
  );
}

/**
 * The notices the host sends, one switch each: every row here is read by the host (`Host::notify`), so nothing on this
 * page is decoration. Usage-limit policies and running-session limit nudges live on Sessions. A browser also says
 * whether it hears them at all (`runtime/push`).
 */
export function NotificationsSection() {
  const settings = useAppStore((state) => state.settings);
  const platform = usePlatform();

  const rows = [
    {
      key: "notify_finished",
      label: "A session finishes",
      description: "A turn ended and nothing is waiting on you.",
    },
    {
      key: "notify_needs_you",
      label: "A session needs you",
      description: "The agent asked a question or wants a tool approved.",
    },
    {
      key: "notify_failed",
      label: "A session fails",
      description: "A turn ended with an error.",
    },
    {
      key: "notify_limited",
      label: "A usage limit runs out",
      description: "The window is spent and the session stops until it resets.",
    },
  ] as const;

  return (
    <div>
      {platform !== null && platform.kind !== "desktop" ? (
        <SettingsSection title="On this device">
          <ThisDeviceRow />
        </SettingsSection>
      ) : null}
      <SettingsSection title="Notices">
        {rows.map((row) => (
          <SettingRow
            key={row.key}
            label={row.label}
            description={row.description}
            control={
              <Switch
                aria-label={row.label}
                checked={settingFlag(settings, row.key, true)}
                onCheckedChange={(next) => writeSetting(row.key, next)}
              />
            }
          />
        ))}
      </SettingsSection>
    </div>
  );
}
