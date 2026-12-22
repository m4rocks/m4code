import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import {
  DeviceScopeSelect,
  ScopeBadge,
  SettingRow,
  SettingSelect,
  SettingsSection,
  SettingText,
  type SettingsEnv,
} from "./rows";
import { settingChoice, settingFlag, settingText, themeSetting, THEMES, type Theme } from "./settings.logic";
import { chooseTheme, writeSetting } from "./writer";

const THEME_LABELS: Record<Theme, string> = { system: "System", dark: "Dark", light: "Light" };

/** Appearance syncs across every connected device; system and terminal settings stay local to each device. */
export function GeneralSection({
  envs = [],
  hostId,
  onPickHost,
}: {
  envs?: SettingsEnv[];
  hostId?: string | null;
  onPickHost?: (id: string) => void;
} = {}) {
  const sharedSettings = useAppStore((state) => state.settings);
  const hostSettings = useAppStore((state) =>
    hostId && state.environments[hostId] ? state.environments[hostId].settings : state.settings,
  );
  const envCount = useAppStore((state) => Object.keys(state.environments).length);
  const multiDevice = envCount > 1;
  const canPickDevice = multiDevice && hostId != null && onPickHost !== undefined && envs.length > 1;

  const theme = themeSetting(sharedSettings);
  const usageDisplay = settingChoice(sharedSettings, "usage_display", ["used", "left"] as const, "used");
  const creditAgents = !settingFlag(sharedSettings, "disable_agent_attribution", false);
  const wakeLock = settingFlag(hostSettings, "wake_lock", true);
  const closeToTray = settingFlag(hostSettings, "close_to_tray", true);
  const tailscaleServe = settingFlag(hostSettings, "tailscale_serve", true);
  const startOnLogin = settingFlag(hostSettings, "start_on_login", false);
  const startBeforeLogin = settingFlag(hostSettings, "start_before_login", false);
  // Only a host that can start before anyone signs in offers to.
  const bootable = useAppStore((state) =>
    ((hostId && state.environments[hostId]?.welcome) || state.welcome)?.host.capabilities.includes("start-before-sign-in") ?? false);
  const shell = settingText(hostSettings, "shell");

  const localAction = (ariaLabel: string) => (
    <>
      <ScopeBadge
        kind="local"
        compact
        label="Local only"
        title="These settings stay on this device and do not sync"
      />
      {canPickDevice ? (
        <DeviceScopeSelect
          envs={envs}
          hostId={hostId}
          onPickHost={onPickHost}
          ariaLabel={ariaLabel}
          compact
          className="w-[152px]"
        />
      ) : null}
    </>
  );

  return (
    <div>
      <SettingsSection
        title="Appearance"
        action={
          multiDevice ? (
            <ScopeBadge
              kind="synced"
              compact
              label={`Synced to ${envCount} devices`}
              title="These settings are the same on every connected device"
            />
          ) : undefined
        }
      >
        <SettingRow
          label="Theme"
          description="System follows your computer's light or dark mode."
          onReset={theme !== "system" ? () => chooseTheme("system") : undefined}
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
          description="Count up what is used, or down what is left."
          onReset={usageDisplay !== "used" ? () => writeSetting("usage_display", "used") : undefined}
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

      <SettingsSection title="Commits and pull requests">
        <SettingRow
          label="Credit agents"
          description="Let agents add themselves as co-authors. Off removes those lines."
          onReset={!creditAgents ? () => writeSetting("disable_agent_attribution", false) : undefined}
          control={
            <Switch
              aria-label="Credit agents"
              checked={creditAgents}
              onCheckedChange={(next) => writeSetting("disable_agent_attribution", !next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="System" action={localAction("Device for system settings")}>
        <SettingRow
          label="Prevent sleep"
          description="Keep this computer awake while m4code runs. The display can still sleep."
          onReset={!wakeLock ? () => writeSetting("wake_lock", true, hostId) : undefined}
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
          description="Closing the window leaves sessions running. Off quits instead."
          onReset={!closeToTray ? () => writeSetting("close_to_tray", true, hostId) : undefined}
          control={
            <Switch
              aria-label="Keep running in tray"
              checked={closeToTray}
              onCheckedChange={(next) => writeSetting("close_to_tray", next, hostId)}
            />
          }
        />
        <SettingRow
          label="Start at sign-in"
          description="Open m4code in the tray, without its window."
          onReset={startOnLogin ? () => writeSetting("start_on_login", false, hostId) : undefined}
          control={
            <Switch
              aria-label="Start at sign-in"
              checked={startOnLogin}
              onCheckedChange={(next) => writeSetting("start_on_login", next, hostId)}
            />
          }
        />
        {(bootable || startBeforeLogin) && (
        <SettingRow
          label="Start before sign-in"
          description="Run sessions from the moment this computer boots."
          onReset={startBeforeLogin ? () => writeSetting("start_before_login", false, hostId) : undefined}
          control={
            <Switch
              aria-label="Start before sign-in"
              checked={startBeforeLogin}
              onCheckedChange={(next) => writeSetting("start_before_login", next, hostId)}
            />
          }
        />
        )}
        <SettingRow
          label="Expose over Tailscale HTTPS"
          description="Let paired phones and browsers reach this computer."
          onReset={!tailscaleServe ? () => writeSetting("tailscale_serve", true, hostId) : undefined}
          control={
            <Switch
              aria-label="Expose over Tailscale HTTPS"
              checked={tailscaleServe}
              onCheckedChange={(next) => writeSetting("tailscale_serve", next, hostId)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        title="Terminal"
        action={localAction("Device for terminal settings")}
        footnote="Leave it empty to use this computer's own shell."
      >
        <SettingRow
          label="Shell executable"
          description="A name on PATH or a full path."
          onReset={shell !== "" ? () => writeSetting("shell", null, hostId) : undefined}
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
