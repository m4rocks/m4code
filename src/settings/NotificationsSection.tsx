import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingsSection } from "./rows";
import { settingFlag } from "./settings.logic";
import { writeSetting } from "./writer";

/**
 * The desktop notices the host sends, one switch each: every row here is read by the host (`Host::notify`), so nothing
 * on this page is decoration. Usage-limit policies and running-session limit nudges live on Sessions.
 */
export function NotificationsSection() {
  const settings = useAppStore((state) => state.settings);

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
      <SettingsSection title="Desktop notifications">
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
