import { useAppStore } from "@/runtime/store";

import { SettingRow, SettingSelect, SettingsSection, SettingText } from "./rows";
import { settingChoice, settingText, themeSetting, THEMES, type Theme } from "./settings.logic";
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
