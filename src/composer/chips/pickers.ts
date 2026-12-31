import { notifyFailure } from "@/chat/actions";
import { modelCatalog, type Choice, type ChoiceRow, type ModelChoice, type PickerModel } from "@/components/ModelPicker";
import type { Effort } from "@/protocol/Effort";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";
import { patchThreadOptimistic } from "@/runtime/store";

import type { StagedHandoff } from "../composerDraft";
import {
  choiceName,
  configOption,
  defaultEffort,
  defaultPermission,
  effortLabel,
  harnessInfo,
  modelEfforts,
  type NewSessionDraft,
} from "../controls.logic";

/**
 * What the composer's model picker offers, as data: the models of every harness that can run, grouped by harness,
 * and the thinking level as the steps of a slider. Permission, project and branch are chips of their own beside it.
 * An open session writes each pick to the host; a session not started yet keeps them in its draft.
 */

/** The thinking slider: a step per level, or none selected for a level the agent keeps to itself. */
function thinkingRow(value: string, choices: Choice[], onPick: (value: string) => void): ChoiceRow {
  return { id: "thinking", label: "Thinking level", value, choices, onPick };
}

const effortChoices = (efforts: Effort[]): Choice[] => efforts.map((effort) => ({ value: effort, label: effortLabel(effort) }));

/** The model value an agent uses for "whatever the account defaults to". */
const AGENT_DEFAULT = "default";

/**
 * Keeps only the models allowed by Settings → Harnesses (already filtered into `HarnessInfo.models`), falling back to
 * every live choice when none overlap so a harness never loses its picker while its catalog is still catching up.
 */
function keepAllowedModels(
  choices: Array<[string, string]>,
  allowed: readonly { id: string }[] | undefined,
): Array<[string, string]> {
  const visible = choices.filter(([id]) => id !== AGENT_DEFAULT);
  const ids = new Set(allowed?.map((model) => model.id));
  const kept = visible.filter(([id]) => ids.has(id));
  return kept.length > 0 ? kept : visible;
}

export function threadPicker({
  threadId,
  summary,
  state,
  harnesses,
  staged,
  onStageHandoff,
}: {
  threadId: string;
  summary: ThreadSummary | undefined;
  state: ThreadState | null;
  harnesses: HarnessInfo[];
  staged: StagedHandoff | null;
  onStageHandoff: (next: StagedHandoff | null) => void;
}): PickerModel {
  const current = summary?.harness ?? null;
  const activeStaged = staged !== null && staged.harness !== current ? staged : null;
  const currentInfo = harnessInfo(harnesses, current);
  const modelOption = configOption(state, "model");
  // The agent's own `default` entry names no model: Claude Code reports it ("Default (recommended)") until the model
  // m4code asked for lands. A live session's choices also include models excluded in Settings, so filter them against
  // the harness's allowed catalog.
  const ownModels: Array<[string, string]> = modelOption
    ? keepAllowedModels(modelOption.choices, currentInfo?.models)
    : (currentInfo?.models.map((model) => [model.id, model.name] as [string, string]) ?? []).filter(
        ([id]) => id !== AGENT_DEFAULT,
      );
  const reported = modelOption?.current ?? null;
  const currentModelValue = summary?.model ?? (reported === AGENT_DEFAULT ? null : reported);

  const displayHarness = activeStaged?.harness ?? current;
  const info = harnessInfo(harnesses, displayHarness);
  const modelValue = activeStaged ? activeStaged.model : currentModelValue;
  const modelName = activeStaged
    ? (info?.models.find((model) => model.id === activeStaged.model)?.name ?? info?.name ?? activeStaged.model)
    : ((currentModelValue === null ? null : choiceName(modelOption, currentModelValue)) ??
        ownModels.find(([id]) => id === currentModelValue)?.[1] ??
        currentInfo?.models.find((model) => model.id === currentModelValue)?.name ??
        currentModelValue ??
        currentInfo?.name ??
        "Model");

  const thought = activeStaged ? null : configOption(state, "thought_level");
  // As with the model, the agent's `default` level names no level of its own, so it is no choice here.
  const thinkingChoices: Choice[] = thought && modelValue === reported
    ? thought.choices.filter(([value]) => value !== AGENT_DEFAULT).map(([value, label]) => ({ value, label }))
    : effortChoices(modelEfforts(info, modelValue));
  const reportedThinking = thought?.current === AGENT_DEFAULT ? null : (thought?.current ?? null);
  // Unknown (the agent's own default, nothing chosen) shows no level rather than claiming the first one.
  const selectedThinking = activeStaged
    ? (activeStaged.effort ?? "")
    : (summary?.effort ?? reportedThinking ?? (thought ? "" : (thinkingChoices[0]?.value ?? "")));
  const level = thinkingChoices.find((choice) => choice.value === selectedThinking);
  const thinking =
    info || thought
      ? thinkingRow(level?.value ?? "", thinkingChoices, (value) => {
          if (activeStaged) {
            onStageHandoff({ ...activeStaged, effort: value as Effort });
            return;
          }
          const rollback = patchThreadOptimistic(threadId, { effort: value });
          void api.setThreadOption(threadId, "thought_level", value).catch((error: unknown) => {
            rollback?.();
            notifyFailure("Could not change the thinking level", error);
          });
        })
      : null;

  return {
    models: modelCatalog(harnesses, current ? { harness: current, models: ownModels } : undefined),
    selected: { harness: displayHarness, model: modelValue },
    modelName,
    effortName: thinking !== null && level !== undefined ? level.label : null,
    onPickModel: (choice) => {
      // Picking a model on another harness stages the handoff until the next message is sent, leaving the current
      // session untouched if the user changes their mind or is still reading/typing.
      if (choice.harness !== current) {
        if (activeStaged?.harness === choice.harness && activeStaged.model === choice.id) return;
        // The level travels with the conversation wherever the other harness offers it; the handoff clears it
        // otherwise, so the new harness starts at its own.
        const level = activeStaged ? activeStaged.effort : (summary?.effort ?? null);
        const offered = modelEfforts(harnessInfo(harnesses, choice.harness), choice.id);
        onStageHandoff({
          harness: choice.harness,
          model: choice.id,
          effort: offered.find((effort) => effort === level) ?? null,
        });
        return;
      }
      if (activeStaged) onStageHandoff(null);
      if (choice.id === currentModelValue) return;
      const rollback = patchThreadOptimistic(threadId, { harness: choice.harness, model: choice.id });
      // The session's own option when it has one; the harness's otherwise, which carries the model along.
      const request = modelOption
        ? api.setThreadOption(threadId, "model", choice.id)
        : api.setThreadHarness(threadId, choice.harness, choice.id);
      request.catch((error: unknown) => {
        rollback?.();
        notifyFailure("Could not change the model", error);
      });
    },
    thinking,
  };
}

export function newSessionPicker({
  value,
  onChange,
  harnesses,
  catalog,
  defaults,
}: {
  value: NewSessionDraft;
  onChange: (patch: Partial<NewSessionDraft>) => void;
  harnesses: HarnessInfo[];
  /** The memoized `modelCatalog(harnesses)`, when the caller keeps one across renders. */
  catalog?: ModelChoice[];
  /** The Settings defaults (`new_session.effort`, `new_session.permission_mode`) a harness switch falls back to. */
  defaults: { effort: unknown; permission: unknown };
}): PickerModel {
  const info = harnessInfo(harnesses, value.harness);
  const permission = value.permission ?? defaultPermission(info, defaults.permission);
  // A draft that names no model runs the agent's own default; say so rather than naming the harness. An agent
  // that never listed its models keeps its name, as before.
  const modelName =
    value.model !== null
      ? (info?.models.find((model) => model.id === value.model)?.name ?? info?.name ?? "No harness")
      : info !== null && info.models.length > 0
        ? "Agent default"
        : (info?.name ?? "No harness");

  return {
    models: catalog ?? modelCatalog(harnesses),
    selected: { harness: value.harness, model: value.model },
    modelName,
    effortName: value.effort ? effortLabel(value.effort) : null,
    defaultOption: {
      label: "Agent default",
      selected: value.model === null,
      onPick: () => onChange({ model: null, effort: null }),
    },
    onPickModel: (choice) => {
      const next = harnessInfo(harnesses, choice.harness);
      if (!next) return;
      // Keep the effort supported by the selected model and the modes supported by its harness.
      // What it can't run falls back to the Settings default, as a new session's first harness does.
      const effort =
        value.effort && modelEfforts(next, choice.id).includes(value.effort)
          ? value.effort
          : defaultEffort(next, defaults.effort, choice.id);
      onChange({
        harness: choice.harness,
        model: choice.id,
        effort,
        permission: next.permissions.includes(permission) ? permission : defaultPermission(next, defaults.permission),
      });
    },
    // No model named means the host picks the effort with the model, so the slider has no levels to offer.
    thinking:
      info && value.model !== null
        ? thinkingRow(value.effort ?? "", effortChoices(modelEfforts(info, value.model)), (effort) => onChange({ effort: effort as Effort }))
        : null,
  };
}
