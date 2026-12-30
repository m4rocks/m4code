import { useAppStore } from "@/runtime/store";

import { FlagRow, LocalScope, ScopeBadge, SelectRow, SettingsSection, SwitchRow, TextRow, type DeviceScope } from "./rows";
import { settingChoice, settingFlag, settingText, sharedSettingsAvailable, themeSetting, THEMES, type Theme } from "./settings.logic";
import { chooseTheme, writeSetting } from "./writer";

const THEME_LABELS: Record<Theme, string> = { system: "System", dark: "Dark", light: "Light" };

/** Appearance syncs across every connected device; system and terminal settings stay local to each device. */
export function GeneralSection(scope: DeviceScope) {
  const { envs, hostId } = scope;
  const sharedSettings = useAppStore((state) => state.settings);
  const hostSettings = useAppStore((state) =>
    hostId && state.environments[hostId] ? state.environments[hostId].settings : state.settings,
  );
  const target = envs.find((env) => env.id === hostId);
  const localDisabled = target !== undefined && target.status !== "open";
  const sharedDisabled = !sharedSettingsAvailable(envs);

  return (
    <div>
      <SettingsSection title="Appearance" action={envs.length > 1 ? <ScopeBadge synced={envs.length} /> : undefined}>
        <SelectRow
          label="Theme"
          description="System follows your computer's light or dark mode."
          value={themeSetting(sharedSettings)}
          fallback="system"
          choices={THEMES.map((value) => ({ value, label: THEME_LABELS[value] }))}
          onPick={chooseTheme}
          disabled={sharedDisabled}
        />
        <SelectRow
          label="Usage meters"
          description="Count up what is used, or down what is left."
          value={settingChoice(sharedSettings, "usage_display", ["used", "left"] as const, "used")}
          fallback="used"
          choices={[
            { value: "used", label: "Used" },
            { value: "left", label: "Left" },
          ]}
          onPick={(next) => writeSetting("usage_display", next)}
          disabled={sharedDisabled}
        />
      </SettingsSection>

      <SettingsSection
        title="Commits and pull requests"
        action={envs.length > 1 ? <ScopeBadge synced={envs.length} /> : undefined}
      >
        <SwitchRow
          label="Credit agents"
          description="Let agents add themselves as co-authors. Off removes those lines."
          checked={!settingFlag(sharedSettings, "disable_agent_attribution", false)}
          fallback
          disabled={sharedDisabled}
          onChange={(next) => writeSetting("disable_agent_attribution", !next)}
        />
      </SettingsSection>

      <SettingsSection title="System" action={<LocalScope {...scope} ariaLabel="Device for system settings" />}>
        <FlagRow
          label="Prevent sleep"
          description="Keep this computer awake while an agent works or waits on you. The display can still sleep."
          settings={hostSettings}
          path="wake_lock"
          hostId={hostId}
          disabled={localDisabled}
        />
        <FlagRow
          label="Keep running in tray"
          description="Closing the window leaves sessions running. Off quits instead."
          settings={hostSettings}
          path="close_to_tray"
          hostId={hostId}
          disabled={localDisabled}
        />
        <FlagRow
          label="Start at sign-in"
          description="Open m4code in the tray, without its window."
          settings={hostSettings}
          path="start_on_login"
          hostId={hostId}
          fallback={false}
          disabled={localDisabled}
        />
        <FlagRow
          label="Auto-resume on startup"
          description="Continue sessions that were working when m4code closed or restarted for an update, and reopen terminal tabs with their scrollback in a fresh shell. Running commands in a terminal are stopped."
          settings={hostSettings}
          path="auto_resume_on_startup"
          hostId={hostId}
          fallback={false}
          disabled={localDisabled}
        />
      </SettingsSection>

      <SettingsSection
        title="Terminal"
        action={<LocalScope {...scope} ariaLabel="Device for terminal settings" />}
        footnote="Leave it empty to use this computer's own shell."
      >
        <TextRow
          label="Shell executable"
          description="A name on PATH or a full path."
          value={settingText(hostSettings, "shell")}
          placeholder="/bin/zsh"
          disabled={localDisabled}
          onCommit={(next) => writeSetting("shell", next === "" ? null : next, hostId)}
        />
      </SettingsSection>
    </div>
  );
}
