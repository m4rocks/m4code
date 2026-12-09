import {
  defaultHandoffTarget,
  harnessLabel,
  LIMIT_KINDS,
  limitKindHint,
  limitKindLabel,
  toPolicy,
  type LimitKind,
} from "@/context/session.logic";
import type { Harness } from "@/protocol/Harness";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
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
  readSetting,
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
  const harnesses = useAppStore((state) => state.harnesses);
  const limit = (readSetting(settings, "limit_policy") as LimitPolicy | null) ?? { kind: "pause" };
  const pickLimit = (kind: LimitKind) => {
    const policy = toPolicy(kind, limit.kind === "handoff" ? limit : defaultHandoffTarget(harnesses));
    if (policy !== null) writeSetting("limit_policy", policy);
  };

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
          label="When a usage limit runs out"
          description={limitKindHint(limit.kind)}
          control={
            <SettingChoices
              label="When a usage limit runs out"
              value={limit.kind}
              options={LIMIT_KINDS.map((value) => ({ value, label: limitKindLabel(value) }))}
              onPick={pickLimit}
            />
          }
        />
        {limit.kind === "handoff" ? (
          <SettingRow
            label="Hand off to"
            description="The harness that takes the turn over, with its default model."
            control={
              <SettingChoices
                label="Hand off to"
                value={limit.harness}
                options={harnesses.map((info) => ({ value: info.harness, label: harnessLabel(info.harness) }))}
                onPick={(harness: Harness) => writeSetting("limit_policy", { kind: "handoff", harness, model: null })}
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
