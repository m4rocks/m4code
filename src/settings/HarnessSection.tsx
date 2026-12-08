import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { Permission } from "@/protocol/Permission";
import { useAppStore } from "@/runtime/store";
import { Badge } from "@/ui/badge";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingSelect, SettingsSection } from "./rows";
import {
  HARNESSES,
  MODEL_DEFAULT,
  PERMISSIONS,
  allModelChoices,
  decodeModel,
  effortLabel,
  enabledHarnesses,
  harnessLabel,
  modelChoices,
  permissionLabel,
  settingChoice,
  settingText,
  storedModel,
  toggleHarness,
} from "./settings.logic";
import { writeSetting } from "./writer";

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** A model no harness reports any more would leave the picker on nothing; keep it visible as its own entry. */
function withStored(choices: { value: string; label: string }[], stored: string) {
  if (stored === MODEL_DEFAULT) return choices;
  if (choices.some((choice) => choice.value === stored)) return choices;
  return [{ value: stored, label: stored }, ...choices];
}

/** Settings → Harnesses: which adapters run, and what a new session starts with. */
export function HarnessSection() {
  const settings = useAppStore((state) => state.settings);
  const harnesses = useAppStore((state) => state.harnesses);

  const known: Harness[] = harnesses.length > 0 ? harnesses.map((info) => info.harness) : [...HARNESSES];
  const enabled = enabledHarnesses(settings, known);
  const defaultHarness = settingChoice<Harness>(settings, "harness", known, known[0] ?? "claude");
  const info = harnesses.find((candidate) => candidate.harness === defaultHarness);

  const modelStored = settingText(settings, "new_session.model");
  const modelValue = modelStored === "" ? MODEL_DEFAULT : `${defaultHarness}:${modelStored}`;
  const modelChoicesForHarness = withStored(modelChoices(info), modelValue);

  const effortStored = settingChoice<Effort | typeof MODEL_DEFAULT>(
    settings,
    "new_session.effort",
    [...EFFORTS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const efforts = info !== undefined && info.efforts.length > 0 ? info.efforts : EFFORTS;

  const permissionStored = settingChoice<Permission | typeof MODEL_DEFAULT>(
    settings,
    "new_session.permission_mode",
    [...PERMISSIONS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const permissions = info !== undefined && info.permissions.length > 0 ? info.permissions : PERMISSIONS;

  const generationValue = storedModel(settings, "text_generation_model");
  const generationChoices = [
    { value: MODEL_DEFAULT, label: "Local summary" },
    ...withStored(
      allModelChoices(harnesses.filter((candidate) => candidate.enabled)),
      generationValue,
    ),
  ];

  const writeModel = (value: string) => {
    if (value === MODEL_DEFAULT) {
      writeSetting("new_session.model", null);
      return;
    }
    const at = value.indexOf(":");
    writeSetting("new_session.model", at === -1 ? value : value.slice(at + 1));
  };

  return (
    <div>
      <SettingsSection title="Enabled harnesses" footnote="A disabled harness does not show in the composer or the session list.">
        {harnesses.length === 0 ? (
          <SettingRow label="No harness has answered yet" description="The host reports them with its first frame." />
        ) : (
          harnesses.map((candidate) => (
            <SettingRow
              key={candidate.harness}
              label={
                <span className="flex items-center gap-2">
                  {candidate.name}
                  {candidate.problem === null ? null : (
                    <Badge variant="outline" className="text-warning">
                      cannot run
                    </Badge>
                  )}
                </span>
              }
              description={candidate.problem ?? undefined}
              control={
                <Switch
                  aria-label={`Enable ${candidate.name}`}
                  checked={enabled.includes(candidate.harness)}
                  onCheckedChange={() =>
                    writeSetting(
                      "enabled_harnesses",
                      toggleHarness(enabled, candidate.harness),
                    )
                  }
                />
              }
            />
          ))
        )}
      </SettingsSection>

      <SettingsSection title="New session defaults">
        <SettingRow
          label="Harness"
          description="What a session started from Home runs in."
          control={
            <SettingSelect
              label="Default harness"
              value={defaultHarness}
              choices={known.map((harness) => ({
                value: harness,
                label: harnessLabel(harness, harnesses.find((candidate) => candidate.harness === harness)),
              }))}
              onPick={(next) => writeSetting("harness", next)}
            />
          }
        />
        <SettingRow
          label="Model"
          description="Leave it on the harness default to let the adapter choose."
          control={
            <SettingSelect
              label="Default model"
              value={modelValue}
              choices={[
                { value: MODEL_DEFAULT, label: "Harness default" },
                ...modelChoicesForHarness,
              ]}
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
              onPick={(next) =>
                writeSetting("new_session.effort", next === MODEL_DEFAULT ? null : next)
              }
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
                ...permissions.map((permission) => ({
                  value: permission,
                  label: permissionLabel(permission),
                })),
              ]}
              onPick={(next) =>
                writeSetting("new_session.permission_mode", next === MODEL_DEFAULT ? null : next)
              }
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        title="Text generation"
        footnote="Session titles and commit messages come from this model. Local summary keeps them on the host."
      >
        <SettingRow
          label="Model"
          control={
            <SettingSelect
              label="Text generation model"
              value={generationValue}
              choices={generationChoices}
              onPick={(next) => {
                const picked = decodeModel(next);
                writeSetting("text_generation_model", picked);
              }}
            />
          }
        />
      </SettingsSection>
    </div>
  );
}
