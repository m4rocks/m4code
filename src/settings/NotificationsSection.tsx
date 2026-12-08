import { useAppStore } from "@/runtime/store";
import { Switch } from "@/ui/switch";

import { SettingRow, SettingSelect, SettingsSection } from "./rows";
import {
  MODEL_DEFAULT,
  allModelChoices,
  decodeModel,
  settingFlag,
  storedModel,
} from "./settings.logic";
import { writeSetting } from "./writer";

/**
 * What the host tells you about usage limits: a one-time notice to the working model, and a hand-off to another
 * model when the running one runs out. Desktop notifications themselves are the host's `notify` events, which
 * arrive as OS notifications; this page decides when the host sends them.
 */
export function NotificationsSection() {
  const settings = useAppStore((state) => state.settings);
  const harnesses = useAppStore((state) => state.harnesses);

  const notifyModel = settingFlag(settings, "notify_model_on_limit", true);
  const autoHandoff = settingFlag(settings, "auto_handoff_on_limit", true);
  const handoffModel = storedModel(settings, "auto_handoff_model");
  const handoffChoices = [
    { value: MODEL_DEFAULT, label: "Automatic" },
    ...allModelChoices(harnesses.filter((candidate) => candidate.enabled)),
  ];

  return (
    <div>
      <SettingsSection title="Usage limits">
        <SettingRow
          label="Notify the model near its limit"
          description="Send a one-time heads-up to the working model when usage reaches 90%."
          control={
            <Switch
              aria-label="Notify the model near its limit"
              checked={notifyModel}
              onCheckedChange={(next) => writeSetting("notify_model_on_limit", next)}
            />
          }
        />
        <SettingRow
          label="Hand off at the limit"
          description="Move a working session to another model instead of stopping when its limit is hit."
          control={
            <Switch
              aria-label="Hand off at the limit"
              checked={autoHandoff}
              onCheckedChange={(next) => writeSetting("auto_handoff_on_limit", next)}
            />
          }
        />
        {autoHandoff ? (
          <SettingRow
            label="Hand-off model"
            description="Automatic picks the best available model for the session."
            control={
              <SettingSelect
                label="Hand-off model"
                value={handoffModel}
                choices={handoffChoices}
                onPick={(next) => writeSetting("auto_handoff_model", decodeModel(next))}
              />
            }
          />
        ) : null}
      </SettingsSection>
    </div>
  );
}
