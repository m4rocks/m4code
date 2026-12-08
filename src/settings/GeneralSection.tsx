import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import {
  SettingChoices,
  SettingNumber,
  SettingRow,
  SettingsSection,
  SettingText,
} from "./rows";
import {
  settingChoice,
  settingCount,
  settingFlag,
  settingText,
  themeSetting,
  THEMES,
  type Theme,
} from "./settings.logic";
import { chooseTheme, writeSetting } from "./writer";

const THEME_LABELS: Record<Theme, string> = { system: "System", dark: "Dark", light: "Light" };

/** Appearance, the shell and what a session does on its own, as the legacy app's General page had them. */
export function GeneralSection() {
  const settings = useAppStore((state) => state.settings);

  const theme = themeSetting(settings);
  const autoCompact = settingFlag(settings, "auto_compact", true);
  const threshold = settingCount(settings, "auto_compact_threshold", 90, { min: 50, max: 95 });
  const followUp = settingChoice(settings, "follow_up", ["queue", "steer"] as const, "queue");
  const usageDisplay = settingChoice(settings, "usage_display", ["used", "left"] as const, "used");
  const shell = settingText(settings, "shell");

  return (
    <div>
      <SettingsSection title="Appearance">
        <SettingRow
          label="Theme"
          description="System follows the desktop's own light or dark appearance."
          control={
            <SettingChoices
              label="Theme"
              value={theme}
              options={THEMES.map((value) => ({ value, label: THEME_LABELS[value] }))}
              onPick={chooseTheme}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Conversation">
        <SettingRow
          label="While the agent is working"
          description="Steer reaches the agent in the turn it is on; Queue waits for it to finish. Cmd/Ctrl+Enter does the other one for a single message."
          control={
            <SettingChoices
              label="While the agent is working"
              value={followUp}
              options={[
                { value: "queue", label: "Queue" },
                { value: "steer", label: "Steer" },
              ]}
              onPick={(next) => writeSetting("follow_up", next)}
            />
          }
        />
        <SettingRow
          label="Auto-compact"
          description="Keep long conversations trim by compacting context between turns."
          control={
            <Switch
              aria-label="Auto-compact"
              checked={autoCompact}
              onCheckedChange={(next) => writeSetting("auto_compact", next)}
            />
          }
        />
        {autoCompact ? (
          <SettingRow
            label="Auto-compact at"
            description="Compact once context usage reaches this share of the window."
            control={
              <SettingNumber
                label="Auto-compact threshold"
                value={threshold}
                min={50}
                max={95}
                suffix="%"
                onCommit={(next) => writeSetting("auto_compact_threshold", next)}
              />
            }
          />
        ) : null}
        <SettingRow
          label="Usage meters"
          description="Show sidebar usage limits as the share used or the share left."
          control={
            <SettingChoices
              label="Usage meters"
              value={usageDisplay}
              options={[
                { value: "used", label: "Used" },
                { value: "left", label: "Left" },
              ]}
              onPick={(next) => writeSetting("usage_display", next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        title="Shell"
        footnote="The terminal pane starts this program; an empty field uses the platform's own shell."
      >
        <SettingRow
          label="Shell executable"
          description="A name on PATH or a full path."
          control={
            <SettingText
              label="Shell executable"
              value={shell}
              placeholder="/bin/zsh"
              onCommit={(next) => writeSetting("shell", next === "" ? null : next)}
            />
          }
        />
      </SettingsSection>
    </div>
  );
}
