import {
  defaultHandoffTarget,
  LIMIT_KINDS,
  limitKindHint,
  limitKindLabel,
  toPolicy,
  type LimitKind,
} from "@/context/session.logic";
import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import { SettingNumber, SettingRow, SettingSelect, SettingsSection } from "./rows";
import {
  HARNESSES,
  MODEL_DEFAULT,
  PERMISSIONS,
  allModelChoices,
  decodeModel,
  effortLabel,
  harnessLabel,
  permissionLabel,
  readSetting,
  settingChoice,
  settingCount,
  settingFlag,
  settingText,
  storedModel,
} from "./settings.logic";
import { writeSetting } from "./writer";

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** A model no harness reports any more would leave the picker on nothing; keep it visible as its own entry. */
function withStored(choices: { value: string; label: string }[], stored: string) {
  if (stored === MODEL_DEFAULT) return choices;
  if (choices.some((choice) => choice.value === stored)) return choices;
  return [{ value: stored, label: stored }, ...choices];
}

/**
 * Settings → Sessions: what a new session starts with, how a running one takes messages and keeps its context, what
 * happens when a usage limit runs out, and the model that names sessions.
 */
export function SessionsSection() {
  const settings = useAppStore((state) => state.settings);
  const infos = useAppStore((state) => state.harnesses);
  const known: Harness[] = infos.length > 0 ? infos.map((info) => info.harness) : [...HARNESSES];
  const enabledInfos = infos.filter((candidate) => candidate.enabled);

  const defaultHarness = settingChoice<Harness>(settings, "harness", known, known[0] ?? "claude");
  const info = infos.find((candidate) => candidate.harness === defaultHarness);
  const modelStored = settingText(settings, "new_session.model");
  const modelValue = modelStored === "" ? MODEL_DEFAULT : `${defaultHarness}:${modelStored}`;
  // The model picks the harness too: a model belongs to one, so a separate harness row only repeated it.
  const modelChoices = withStored(allModelChoices(enabledInfos), modelValue);
  const effortStored = settingChoice<Effort | typeof MODEL_DEFAULT>(
    settings,
    "new_session.effort",
    [...EFFORTS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const efforts = info !== undefined && info.efforts.length > 0 ? info.efforts : EFFORTS;
  const permissionStored = settingChoice<string>(
    settings,
    "new_session.permission_mode",
    [...PERMISSIONS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const permissions = info !== undefined && info.permissions.length > 0 ? info.permissions : PERMISSIONS;
  const generationValue = storedModel(settings, "text_generation_model");
  const generationChoices = [
    { value: MODEL_DEFAULT, label: "Local summary" },
    ...withStored(allModelChoices(enabledInfos), generationValue),
  ];
  const writeModel = (value: string) => {
    if (value === MODEL_DEFAULT) {
      writeSetting("new_session.model", null);
      return;
    }
    const picked = decodeModel(value);
    if (picked === null) return;
    writeSetting("harness", picked.harness);
    writeSetting("new_session.model", picked.id);
  };

  const autoCompact = settingFlag(settings, "auto_compact", true);
  const threshold = settingCount(settings, "auto_compact_threshold", 90, { min: 50, max: 95 });
  const followUp = settingChoice(settings, "follow_up", ["queue", "steer"] as const, "queue");
  const limit = (readSetting(settings, "limit_policy") as LimitPolicy | null) ?? { kind: "pause" };
  const pickLimit = (kind: LimitKind) => {
    const policy = toPolicy(kind, limit.kind === "handoff" ? limit : defaultHandoffTarget(infos));
    if (policy !== null) writeSetting("limit_policy", policy);
  };

  return (
    <div>
      <SettingsSection title="New sessions">
        <SettingRow
          label="Model"
          description="The harness and model a new session runs. Harness default lets the adapter choose."
          control={
            <SettingSelect
              label="Default model"
              value={modelValue}
              choices={[{ value: MODEL_DEFAULT, label: "Harness default" }, ...modelChoices]}
              onPick={writeModel}
            />
          }
        />
        <SettingRow
          label="Effort"
          description="Reasoning depth for a new session."
          control={
            <SettingSelect
              label="Default effort"
              value={effortStored}
              choices={[
                { value: MODEL_DEFAULT, label: "Harness default" },
                ...efforts.map((effort) => ({ value: effort, label: effortLabel(effort) })),
              ]}
              onPick={(next) => writeSetting("new_session.effort", next === MODEL_DEFAULT ? null : next)}
            />
          }
        />
        <SettingRow
          label="Permission mode"
          description="How tool calls and file edits are approved."
          control={
            <SettingSelect
              label="Default permission mode"
              value={permissionStored}
              choices={[
                { value: MODEL_DEFAULT, label: "Harness default" },
                ...permissions.map((permission) => ({ value: permission, label: permissionLabel(permission) })),
              ]}
              onPick={(next) => writeSetting("new_session.permission_mode", next === MODEL_DEFAULT ? null : next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="While a session runs">
        <SettingRow
          label="Messages sent while the agent works"
          description="Steer reaches the agent in the turn it is on; Queue waits for it to finish. Cmd/Ctrl+Enter does the other one for a single message."
          control={
            <SettingSelect
              label="While the agent is working"
              value={followUp}
              choices={[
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
      </SettingsSection>

      <SettingsSection title="Usage limits">
        <SettingRow
          label="When a usage limit runs out"
          description={limitKindHint(limit.kind)}
          control={
            <SettingSelect
              label="When a usage limit runs out"
              value={limit.kind}
              choices={LIMIT_KINDS.map((value) => ({ value, label: limitKindLabel(value) }))}
              onPick={pickLimit}
            />
          }
        />
        {limit.kind === "handoff" ? (
          <SettingRow
            label="Hand off to"
            description="The harness that takes the turn over, with its default model."
            control={
              <SettingSelect
                label="Hand off to"
                value={limit.harness}
                choices={infos.map((candidate) => ({ value: candidate.harness, label: harnessLabel(candidate.harness) }))}
                onPick={(harness: Harness) => writeSetting("limit_policy", { kind: "handoff", harness, model: null })}
              />
            }
          />
        ) : null}
      </SettingsSection>

      <SettingsSection
        title="Titles and commit messages"
        footnote="Session titles and commit messages come from this model. Local summary keeps them on the host."
      >
        <SettingRow
          label="Model"
          control={
            <SettingSelect
              label="Text generation model"
              value={generationValue}
              choices={generationChoices}
              onPick={(next) => writeSetting("text_generation_model", decodeModel(next))}
            />
          }
        />
      </SettingsSection>
    </div>
  );
}
