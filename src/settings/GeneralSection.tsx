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
          description="System follows the desktop's own light or dark appearance."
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
          description="Show sidebar usage limits as the share used or the share left."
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
          description="Keep agent co-authors and generated-by lines. Turned off, m4code removes them from what it commits and asks every agent to leave them out."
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
          description="Keep this machine from sleeping while m4code is running. The display can still sleep."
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
          description="Show the tray icon and keep sessions running when you close the window. Turn this off to hide the icon and quit on close."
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
          description="Open m4code in the tray when you sign in, without showing the window."
          onReset={startOnLogin ? () => writeSetting("start_on_login", false, hostId) : undefined}
          control={
            <Switch
              aria-label="Start at sign-in"
              checked={startOnLogin}
              onCheckedChange={(next) => writeSetting("start_on_login", next, hostId)}
            />
          }
        />
        <SettingRow
          label="Start before sign-in"
          description="Run sessions and paired devices unattended from the moment this machine boots. The window joins them when you sign in. Available on Linux; macOS and Windows keep agent sign-ins locked until you sign in."
          onReset={startBeforeLogin ? () => writeSetting("start_before_login", false, hostId) : undefined}
          control={
            <Switch
              aria-label="Start before sign-in"
              checked={startBeforeLogin}
              onCheckedChange={(next) => writeSetting("start_before_login", next, hostId)}
            />
          }
        />
        <SettingRow
          label="Expose over Tailscale HTTPS"
          description="Automatically configure Tailscale Serve on startup for paired web and mobile clients."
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
        footnote="The terminal pane starts this program on this machine; an empty field uses the platform's own shell."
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
