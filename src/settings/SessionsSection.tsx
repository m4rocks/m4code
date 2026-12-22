import { useState } from "react";

import { cacheBudget, setCacheBudget } from "@/runtime/relay";
import { modelEfforts } from "@/composer/controls.logic";
import { ModelPicker, modelCatalog, type PickerModel } from "@/components/ModelPicker";
import {
  defaultHandoffTarget,
  LIMIT_KINDS,
  limitKindHint,
  limitKindLabel,
  toPolicy,
  type LimitKind,
} from "@/context/session.logic";
import { config as intelligenceConfig, DEFAULTS as INTELLIGENCE, path as intelligencePath, type Config as IntelligenceConfig } from "@/intelligence/config";
import { HARNESSES, harnessLabel } from "@/lib/harness";
import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { LimitPolicy } from "@/protocol/LimitPolicy";
import type { Permission } from "@/protocol/Permission";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { useAppStore } from "@/runtime/store";
import { Slider } from "@/ui/slider";
import { Switch } from "@/ui/switch";

import { SettingNumber, SettingRow, SettingSelect, SettingsSection } from "./rows";
import {
  MODEL_DEFAULT,
  PERMISSIONS,
  effortLabel,
  followUpSetting,
  permissionLabel,
  readSetting,
  settingChoice,
  COMPACT_K,
  compactThresholdK,
  settingFlag,
  settingText,
} from "./settings.logic";
import { useModelSetting } from "./useModelSetting";
import { writeSetting, writeSettings } from "./writer";

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Settings → Sessions: what a new session starts with, how a running one takes messages, thinks and keeps its context,
 * what happens near and at a usage limit, the models that name things, and how finished turns went.
 */
export function SessionsSection() {
  const [budget, setBudget] = useState(cacheBudget);
  const settings = useAppStore((state) => state.settings);
  const infos = useAppStore((state) => state.harnesses);
  const known: Harness[] = infos.length > 0 ? infos.map((info) => info.harness) : [...HARNESSES];

  const defaultHarness = settingChoice<Harness>(settings, "harness", known, known[0] ?? "claude");
  const info = infos.find((candidate) => candidate.harness === defaultHarness);
  const modelStored = settingText(settings, "new_session.model");
  const models = modelCatalog(infos);
  const effortStored = settingChoice<Effort | typeof MODEL_DEFAULT>(
    settings,
    "new_session.effort",
    [...EFFORTS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const efforts = info !== undefined ? modelEfforts(info, modelStored) : EFFORTS;
  const effortChoices = [
    { value: MODEL_DEFAULT, label: "Harness default" },
    ...(effortStored !== MODEL_DEFAULT && !efforts.includes(effortStored)
      ? [{ value: effortStored, label: `${effortLabel(effortStored)} (not supported)` }]
      : []),
    ...efforts.map((effort) => ({ value: effort, label: effortLabel(effort) })),
  ];
  const permissionStored = settingChoice<Permission | typeof MODEL_DEFAULT>(
    settings,
    "new_session.permission_mode",
    [...PERMISSIONS, MODEL_DEFAULT],
    MODEL_DEFAULT,
  );
  const permissions = info !== undefined && info.permissions.length > 0 ? info.permissions : PERMISSIONS;
  const permissionChoices = [
    { value: MODEL_DEFAULT, label: "Harness default" },
    ...(permissionStored !== MODEL_DEFAULT && !permissions.includes(permissionStored)
      ? [{ value: permissionStored, label: `${permissionLabel(permissionStored)} (not supported)` }]
      : []),
    ...permissions.map((permission) => ({ value: permission, label: permissionLabel(permission) })),
  ];

  const newSessionPickerModel: PickerModel = {
    models,
    selected: {
      harness: infos.length > 0 || modelStored !== "" ? defaultHarness : null,
      model: modelStored === "" ? null : modelStored,
    },
    modelName:
      modelStored === ""
        ? "Harness default"
        : (info?.models.find((model) => model.id === modelStored)?.name ?? modelStored),
    effortName: null,
    defaultOption: {
      label: "Harness default",
      selected: modelStored === "",
      onPick: () => writeSetting("new_session.model", null),
    },
    onPickModel: (choice) => {
      const next = infos.find((candidate) => candidate.harness === choice.harness);
      const updates: Array<[string, JsonValue]> = [
        ["harness", choice.harness],
        ["new_session.model", choice.id],
      ];
      if (next && effortStored !== MODEL_DEFAULT && !modelEfforts(next, choice.id).includes(effortStored)) {
        updates.push(["new_session.effort", null]);
      }
      if (
        next &&
        next.permissions.length > 0 &&
        permissionStored !== MODEL_DEFAULT &&
        !next.permissions.includes(permissionStored)
      ) {
        updates.push(["new_session.permission_mode", null]);
      }
      writeSettings(updates);
    },
    thinking: null,
  };

  const generation = useModelSetting("text_generation_model", "Local summary");
  const architecture = useModelSetting("architecture_model", null);
  const advisor = useModelSetting("advisor_model", "Automatic");
  const scout = useModelSetting("scout_model", "Automatic", { none: true });

  const idleCompact = settingFlag(settings, "idle_compact", true);
  const autoCompact = settingFlag(settings, "auto_compact", true);
  const threshold = compactThresholdK(settings);
  const followUp = followUpSetting(settings);
  const notifyModelOnLimit = settingFlag(settings, "notify_model_on_limit", true);
  const autoClose = settingFlag(settings, "auto_close_github", true);
  const removeMerged = settingFlag(settings, "remove_merged_worktrees", true);
  const auto = intelligenceConfig(settings);
  const saveAuto = (patch: Partial<IntelligenceConfig>) => writeSetting(intelligencePath, { ...auto, ...patch });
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
          onReset={modelStored !== "" ? () => writeSetting("new_session.model", null) : undefined}
          resetLabel="Revert default model to default"
          control={
            <ModelPicker
              picker={newSessionPickerModel}
              side="bottom"
              align="end"
              modal
              ariaLabel="Default model"
              className="min-w-40 max-sm:col-span-full max-sm:w-full"
            />
          }
        />
        <SettingRow
          label="Effort"
          description="Reasoning depth for a new session."
          onReset={effortStored !== MODEL_DEFAULT ? () => writeSetting("new_session.effort", null) : undefined}
          control={
            <SettingSelect
              label="Default effort"
              value={effortStored}
              choices={effortChoices}
              onPick={(next) => writeSetting("new_session.effort", next === MODEL_DEFAULT ? null : next)}
            />
          }
        />
        <SettingRow
          label="Permission mode"
          description="How tool calls and file edits are approved."
          onReset={permissionStored !== MODEL_DEFAULT ? () => writeSetting("new_session.permission_mode", null) : undefined}
          control={
            <SettingSelect
              label="Default permission mode"
              value={permissionStored}
              choices={permissionChoices}
              onPick={(next) => writeSetting("new_session.permission_mode", next === MODEL_DEFAULT ? null : next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="While a session runs">
        <SettingRow
          label="Auto effort"
          description="Set how much a session thinks from what you ask: less for small edits, more for planning, debugging and review, and more again after two failed or undone turns or a “Too shallow” rating. Changing effort can make the agent reread the whole conversation, so it changes only once the cache is gone or the session struggles."
          onReset={auto.autoEffort !== INTELLIGENCE.autoEffort ? () => saveAuto({ autoEffort: INTELLIGENCE.autoEffort }) : undefined}
          control={<Switch aria-label="Auto effort" checked={auto.autoEffort} onCheckedChange={(autoEffort) => saveAuto({ autoEffort })} />}
        />
        <SettingRow
          label="Messages sent while the agent works"
          description="Steer sends during the turn when supported or goes first afterward. Queue waits its turn. Cmd/Ctrl+Enter does the other one for a single message."
          onReset={followUp !== "steer" ? () => writeSetting("follow_up", "steer") : undefined}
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
          onReset={!autoCompact ? () => writeSetting("auto_compact", true) : undefined}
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
            description="Enter thousands of context tokens. For example, 100 means 100,000 tokens. Queued messages go first."
            onReset={threshold !== COMPACT_K.default ? () => writeSetting("auto_compact_k", COMPACT_K.default) : undefined}
            control={
              <SettingNumber
                label="Auto-compact threshold in thousands of tokens"
                value={threshold}
                min={COMPACT_K.min}
                max={COMPACT_K.max}
                suffix="k tokens"
                onCommit={(next) => writeSetting("auto_compact_k", next)}
              />
            }
          />
        ) : null}
        <SettingRow
          label="Compact when idle"
          description="At 40k tokens or more, compact 30 seconds before cache expiry when the agent reports a lifetime or repeated measurements agree. This uses tokens and can lose detail."
          onReset={!idleCompact ? () => writeSetting("idle_compact", true) : undefined}
          control={
            <Switch
              aria-label="Compact when idle"
              checked={idleCompact}
              onCheckedChange={(next) => writeSetting("idle_compact", next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Closing">
        <SettingRow
          label="Close the session when all GitHub items close"
          description="When every attached issue or pull request is closed or merged, give the agent one cleanup turn. Close the session only after it finishes successfully."
          onReset={!autoClose ? () => writeSetting("auto_close_github", true) : undefined}
          control={
            <Switch
              aria-label="Close the session when all GitHub items close"
              checked={autoClose}
              onCheckedChange={(next) => writeSetting("auto_close_github", next)}
            />
          }
        />
        <SettingRow
          label="Remove its worktree once merged"
          description="Closing a session deletes the worktree m4code made for it, without asking, when it has no changed files and its commits or its pull request are merged. Worktrees with ignored files that exist nowhere else, such as .env.local, stay, and so do those another open session uses."
          onReset={!removeMerged ? () => writeSetting("remove_merged_worktrees", true) : undefined}
          control={
            <Switch
              aria-label="Remove its worktree once merged"
              checked={removeMerged}
              onCheckedChange={(next) => writeSetting("remove_merged_worktrees", next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Usage limits" footnote="You always pick the agent and model. Suggestions only offer a switch.">
        <SettingRow
          label="Agent suggestions"
          description="Suggest another agent when the current one is running low or spending too fast, when this session's cache has expired so switching is cheap, or when another subscription is about to reset unused."
          onReset={auto.suggestions !== INTELLIGENCE.suggestions ? () => saveAuto({ suggestions: INTELLIGENCE.suggestions }) : undefined}
          control={<Switch aria-label="Agent suggestions" checked={auto.suggestions} onCheckedChange={(suggestions) => saveAuto({ suggestions })} />}
        />
        {auto.suggestions ? (
          <SettingRow
            label={`Running low below ${auto.reserve}%`}
            description="When an agent has less than this left of a usage window, m4code suggests one with more room."
            onReset={auto.reserve !== INTELLIGENCE.reserve ? () => saveAuto({ reserve: INTELLIGENCE.reserve }) : undefined}
            resetLabel="Revert running low threshold to default"
          >
            <div className="w-full pt-2">
              <Slider
                aria-label="Running low threshold"
                min={5}
                max={50}
                step={5}
                value={[auto.reserve]}
                onValueChange={([reserve]) => {
                  if (reserve !== undefined) saveAuto({ reserve });
                }}
              />
            </div>
          </SettingRow>
        ) : null}
        <SettingRow
          label="When a usage limit runs out"
          description={limitKindHint(limit.kind)}
          onReset={limit.kind !== "pause" ? () => writeSetting("limit_policy", { kind: "pause" }) : undefined}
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
        <SettingRow
          label="Notify agents on usage pace and limits"
          description="Tell the agent early when spending outpaces the window (including headroom on other permitted subagent harnesses) so it can work more efficiently, and warn once at 90% so it can wrap up cleanly."
          onReset={!notifyModelOnLimit ? () => writeSetting("notify_model_on_limit", true) : undefined}
          control={
            <Switch
              aria-label="Notify agents on usage pace and limits"
              checked={notifyModelOnLimit}
              onCheckedChange={(next) => writeSetting("notify_model_on_limit", next)}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Offline conversations" footnote="Keep recent conversations on this device to read or continue on a linked desktop. Older copies make room for newer ones. Project files stay on their original computer.">
        <SettingRow label="Storage on this device" control={
          <SettingNumber label="Offline conversation storage" value={budget} min={8} max={512} suffix="MB"
            onCommit={(value) => { setCacheBudget(value); setBudget(value); }} />
        } />
      </SettingsSection>

      <SettingsSection
        title="Background models"
        footnote="Titles and commit messages come from the text model; Local summary keeps them on the host. The architecture model names a project's components from an outline of its source, so a mid-size model is enough. Advisor is the default for ask_advisor, and a session can set its own in the Context panel; Automatic picks a strong, permitted model with quota left. Context scout gathers a compact Context Pack before heavy tasks and for scout_context; Automatic picks a fast, smaller model, and None disables it."
      >
        <SettingRow
          label="Titles and commit messages"
          onReset={generation.reset}
          resetLabel="Revert text generation model to default"
          control={
            <ModelPicker
              picker={generation.picker}
              side="bottom"
              align="end"
              modal
              ariaLabel="Text generation model"
              className="min-w-40 max-sm:col-span-full max-sm:w-full"
            />
          }
        />
        <SettingRow
          label="Architecture"
          onReset={architecture.reset}
          resetLabel="Clear the architecture model"
          control={
            <ModelPicker
              picker={architecture.picker}
              side="bottom"
              align="end"
              modal
              ariaLabel="Architecture model"
              className="min-w-40 max-sm:col-span-full max-sm:w-full"
            />
          }
        />
        <SettingRow
          label="Advisor"
          onReset={advisor.reset}
          resetLabel="Revert the advisor model to automatic"
          control={
            <ModelPicker
              picker={advisor.picker}
              side="bottom"
              align="end"
              modal
              ariaLabel="Advisor model"
              className="min-w-40 max-sm:col-span-full max-sm:w-full"
            />
          }
        />
        <SettingRow
          label="Context scout"
          onReset={scout.reset}
          resetLabel="Revert the context scout model to automatic"
          control={
            <ModelPicker
              picker={scout.picker}
              side="bottom"
              align="end"
              modal
              ariaLabel="Context scout model"
              className="min-w-40 max-sm:col-span-full max-sm:w-full"
            />
          }
        />
      </SettingsSection>
    </div>
  );
}
