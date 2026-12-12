import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingSelect, SettingsSection, SettingText } from "./rows";
import { settingChoice, settingFlag, settingText, themeSetting, THEMES, type Theme } from "./settings.logic";
import { chooseTheme, writeSetting } from "./writer";

const THEME_LABELS: Record<Theme, string> = { system: "System", dark: "Dark", light: "Light" };

/** How the window looks (synced across all devices) and the shell this device's terminal starts (per-device). */
export function GeneralSection({ hostId }: { hostId?: string | null } = {}) {
  const sharedSettings = useAppStore((state) => state.settings);
  const hostSettings = useAppStore((state) =>
    hostId && state.environments[hostId] ? state.environments[hostId].settings : state.settings,
  );
  const hostName = useAppStore((state) => (hostId ? state.environments[hostId]?.name : undefined));
  const multiDevice = useAppStore((state) => Object.keys(state.environments).length > 1);

  const theme = themeSetting(sharedSettings);
  const usageDisplay = settingChoice(sharedSettings, "usage_display", ["used", "left"] as const, "used");
  const activityLayout = settingChoice(
    sharedSettings,
    "client.activityLayout",
    ["single", "split"] as const,
    "single",
  );
  const wakeLock = settingFlag(hostSettings, "wake_lock", true);
  const closeToTray = settingFlag(hostSettings, "close_to_tray", true);
  const tailscaleServe = settingFlag(hostSettings, "tailscale_serve", true);
  const autoUpdate = settingFlag(hostSettings, "auto_update", true);
  const shell = settingText(hostSettings, "shell");

  return (
    <div>
      <SettingsSection title="Appearance">
        <SettingRow
          label="Theme"
          description="System follows the desktop's own light or dark appearance."
          control={
            <SettingSelect
              label="Theme"
              value={theme}
              choices={THEMES.map((value) => ({ value, label: THEME_LABELS[value] }))}
              onPick={chooseTheme}
            />
          }
        />
        <SettingRow
          label="Usage meters"
          description="Show sidebar usage limits as the share used or the share left."
          control={
            <SettingSelect
              label="Usage meters"
              value={usageDisplay}
              choices={[
                { value: "used", label: "Used" },
                { value: "left", label: "Left" },
              ]}
              onPick={(next) => writeSetting("usage_display", next)}
            />
          }
        />
        <SettingRow
          label="Turn activity"
          description="Keep a turn's steps and mid-turn commentary in one block, or split into separate strips whenever the agent speaks."
          control={
            <SettingSelect
              label="Turn activity"
              value={activityLayout}
              choices={[
                { value: "single", label: "Single block" },
                { value: "split", label: "Split on talk" },
              ]}
              onPick={(next) => writeSetting("client.activityLayout", next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title={multiDevice && hostName ? `System (${hostName})` : "System"}>
        <SettingRow
          label="Prevent sleep"
          description="Keep this machine from sleeping while m4code is running. The display can still sleep."
          control={
            <Switch
              aria-label="Prevent sleep"
              checked={wakeLock}
              onCheckedChange={(next) => writeSetting("wake_lock", next, hostId)}
            />
          }
        />
        <SettingRow
          label="Keep running in tray"
          description="Closing the window hides m4code to the system tray so sessions keep running."
          control={
            <Switch
              aria-label="Keep running in tray"
              checked={closeToTray}
              onCheckedChange={(next) => writeSetting("close_to_tray", next, hostId)}
            />
          }
        />
        <SettingRow
          label="Expose over Tailscale HTTPS"
          description="Automatically configure Tailscale Serve on startup for paired web and mobile clients."
          control={
            <Switch
              aria-label="Expose over Tailscale HTTPS"
              checked={tailscaleServe}
              onCheckedChange={(next) => writeSetting("tailscale_serve", next, hostId)}
            />
          }
        />
        <SettingRow
          label="Check for updates"
          description="Automatically check for new m4code releases in the background."
          control={
            <Switch
              aria-label="Check for updates"
              checked={autoUpdate}
              onCheckedChange={(next) => writeSetting("auto_update", next, hostId)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        title={multiDevice && hostName ? `Terminal (${hostName})` : "Terminal"}
        footnote="The terminal pane starts this program on this machine; an empty field uses the platform's own shell."
      >
        <SettingRow
          label="Shell executable"
          description="A name on PATH or a full path. Stays specific to this device."
          control={
            <SettingText
              label="Shell executable"
              value={shell}
              placeholder="/bin/zsh"
              onCommit={(next) => writeSetting("shell", next === "" ? null : next, hostId)}
            />
          }
        />
      </SettingsSection>
    </div>
  );
}
