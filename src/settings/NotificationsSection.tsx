import { useState } from "react";
import { toast } from "sonner";

import { cn } from "@/lib/utils";
import { messageOf } from "@/lib/errors";
import { isInstalledApp, isIos } from "@/lib/pwa";
import { usePlatform } from "@/platform/usePlatform";
import { disablePush, enablePush, pushState, type PushState } from "@/runtime/push";
import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import { ScopeBadge, SettingRow, SettingsSection } from "./rows";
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
  const envCount = useAppStore((state) => Object.keys(state.environments).length);
  const platform = usePlatform();
  const showLocalPush = platform !== null && platform.kind !== "desktop";
  const multiDevice = envCount > 1;
  // Heard nowhere here until this browser is allowed to: the switches under it say so rather than look in force.
  const [heard, setHeard] = useState(() => pushState() === "on");
  const silent = showLocalPush && !heard;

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
      {showLocalPush ? (
        <SettingsSection
          title="On this device"
          action={
            <ScopeBadge
              kind="local"
              compact
              label="Local only"
              title="Only affects notifications in this browser"
            />
          }
        >
          <ThisDeviceRow onChange={() => setHeard(pushState() === "on")} />
        </SettingsSection>
      ) : null}
      <SettingsSection
        title="What to hear about"
        footnote={silent ? "Notifications are off on this device. These still apply to your others." : showLocalPush ? "These apply to every device that has notifications on." : undefined}
        action={
          showLocalPush && multiDevice ? (
            <ScopeBadge
              kind="synced"
              compact
              label={`Synced to ${envCount} devices`}
              title="These settings are the same on every connected device"
            />
          ) : undefined
        }
      >
        <div className={cn(silent && "opacity-60")}>
        {rows.map((row) => {
          const checked = settingFlag(settings, row.key, true);
          return (
            <SettingRow
              key={row.key}
              label={row.label}
              description={row.description}
              onReset={!checked ? () => writeSetting(row.key, true) : undefined}
              control={
                <Switch
                  aria-label={row.label}
                  checked={checked}
                  onCheckedChange={(next) => writeSetting(row.key, next)}
                />
              }
            />
          );
        })}
        </div>
      </SettingsSection>
    </div>
  );
}
