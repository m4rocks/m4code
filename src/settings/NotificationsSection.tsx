import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingsSection } from "./rows";
import { settingFlag } from "./settings.logic";
import { writeSetting } from "./writer";

/**
 * The desktop notices the host sends, one switch each, and the heads-up it gives the model: every row here is read by
 * the host (`Host::notify` and the session's limit watch), so nothing on this page is decoration. When a usage limit
 * runs out is a session policy, decided on Sessions.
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

      <SettingsSection title="The model">
        <SettingRow
          label="Notify the model near its limit"
          description="While a turn runs, tell the model once per window when usage reaches 90%, so it can wrap up cleanly."
          control={
            <Switch
              aria-label="Notify the model near its limit"
              checked={settingFlag(settings, "notify_model_on_limit", true)}
              onCheckedChange={(next) => writeSetting("notify_model_on_limit", next)}
            />
          }
        />
      </SettingsSection>
    </div>
  );
}
