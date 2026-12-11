import { toast } from "sonner";

import {
  modelCatalog,
  stepChoice,
  type Choice,
  type ChoiceRow,
  type ModelChoice,
  type PickerModel,
} from "@/components/ModelPicker";
import type { Effort } from "@/protocol/Effort";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";
import { patchThreadOptimistic, patchThreadStateOptimistic } from "@/runtime/store";

import type { StagedHandoff } from "../composerDraft";
import {
  choiceName,
  configOption,
  currentMode,
  defaultEffort,
  defaultPermission,
  effortLabel,
  harnessInfo,
  modeChoices,
  type NewSessionDraft,
} from "../controls.logic";

/**
 * What the composer's model picker offers, as data: the models of every harness that can run, grouped by harness,
 * the thinking level as the steps of a slider, and the agent's mode. Permission, project and branch are chips of
 * their own beside it. An open session writes each pick to the host; a session not started yet keeps them in its
 * draft.
 */

export { stepChoice, type Choice, type ChoiceRow, type ModelChoice, type PickerModel };

/** A rejected pick leaves the setting where it was and says so; the host's message is the useful part. */
function report(what: string) {
  return (error: unknown) => {
    toast.error(what, { description: error instanceof Error ? error.message : String(error) });
  };
}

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
  if (!allowed || allowed.length === 0) return visible;
  const ids = new Set(allowed.map((model) => model.id));
  const kept = visible.filter(([id]) => ids.has(id));
  return kept.length > 0 ? kept : visible;
}

export function threadPicker({
  threadId,
  summary,
  state,
  harnesses,
  staged = null,
  onStageHandoff,
}: {
  threadId: string;
  summary: ThreadSummary | undefined;
  state: ThreadState | null;
  harnesses: HarnessInfo[];
  staged?: StagedHandoff | null;
  onStageHandoff?: (next: StagedHandoff | null) => void;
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
        currentInfo?.name ??
        "Model");

  const thought = activeStaged ? null : configOption(state, "thought_level");
  const fallbackEfforts: Choice[] =
    info && info.efforts.length > 0
      ? info.efforts.map((effort) => ({ value: effort, label: effortLabel(effort) }))
      : [];
  // As with the model, the agent's `default` level names no level of its own, so it is no choice here.
  const thinkingChoices: Choice[] = thought
    ? thought.choices.filter(([value]) => value !== AGENT_DEFAULT).map(([value, label]) => ({ value, label }))
    : fallbackEfforts;
  const reportedThinking = thought?.current === AGENT_DEFAULT ? null : (thought?.current ?? null);
  // Unknown (the agent's own default, nothing chosen) shows no level rather than claiming the first one.
  const thinkingValue = activeStaged
    ? (activeStaged.effort ?? "")
    : ((summary?.effort ?? null) ?? reportedThinking ?? (thought ? "" : (thinkingChoices[0]?.value ?? "")));
  const thinking: ChoiceRow | null =
    thinkingChoices.length > 0
      ? {
          id: "thinking",
          label: "Thinking",
          value: thinkingValue,
          choices: thinkingChoices,
          onPick: (value) => {
            if (activeStaged && onStageHandoff) {
              onStageHandoff({ ...activeStaged, effort: value as Effort });
              return;
            }
            const rollback = patchThreadOptimistic(threadId, { effort: value });
            void api.setThreadOption(threadId, "thought_level", value).catch((error) => {
              rollback?.();
              report("Could not change the thinking level")(error);
            });
          },
        }
      : null;
  const modes = activeStaged ? [] : modeChoices(state);
  const mode: ChoiceRow | null =
    modes.length > 0
      ? {
          id: "mode",
          label: "Mode",
          value: currentMode(state) ?? "",
          choices: modes.map(([value, label]) => ({ value, label })),
          // ACP modes travel as a config option; the host routes the category to the session.
          onPick: (value) => {
            const rollback = patchThreadStateOptimistic(threadId, (cur) => ({
              ...cur,
              mode: value,
              config: cur.config.map((opt) =>
                opt.category === "mode" || opt.id === "mode" ? { ...opt, current: value } : opt,
              ),
            }));
            void api.setThreadOption(threadId, "mode", value).catch((error) => {
              rollback?.();
              report("Could not change the mode")(error);
            });
          },
        }
      : null;

  const effortName =
    thinking !== null && thinkingValue !== ""
      ? (thinkingChoices.find((choice) => choice.value === thinkingValue)?.label ??
        effortLabel(thinkingValue as Effort))
      : null;

  return {
    models: modelCatalog(harnesses, current ? { harness: current, models: ownModels } : undefined),
    selected: { harness: displayHarness, model: modelValue },
    modelName,
    effortName,
    onPickModel: (choice) => {
      // Picking a model on another harness stages the handoff until the next message is sent, leaving the current
      // session untouched if the user changes their mind or is still reading/typing.
      if (choice.harness !== current && onStageHandoff) {
        if (activeStaged && activeStaged.harness === choice.harness && activeStaged.model === choice.id) return;
        // The level travels with the conversation wherever the other harness offers it; the handoff clears it
        // otherwise, so the new harness starts at its own.
        const level = activeStaged ? activeStaged.effort : (summary?.effort ?? null);
        const offered = harnessInfo(harnesses, choice.harness)?.efforts ?? [];
        onStageHandoff({
          harness: choice.harness,
          model: choice.id,
          effort: offered.find((effort) => effort === level) ?? null,
        });
        return;
      }
      if (activeStaged && onStageHandoff) {
        onStageHandoff(null);
      }
      if (choice.harness === current && choice.id === currentModelValue) return;
      const rollback = patchThreadOptimistic(threadId, {
        harness: choice.harness,
        model: choice.id,
      });
      // The session's own option when it has one; a harness switch otherwise, which carries the model along.
      const request =
        choice.harness === current && modelOption
          ? api.setThreadOption(threadId, "model", choice.id)
          : api.setThreadHarness(threadId, choice.harness, choice.id);
      request.catch((error) => {
        rollback?.();
        report("Could not change the model")(error);
      });
    },
    thinking,
    mode,
  };
}

export function newSessionPicker({
  value,
  onChange,
  harnesses,
  defaults,
}: {
  value: NewSessionDraft;
  onChange: (patch: Partial<NewSessionDraft>) => void;
  harnesses: HarnessInfo[];
  /** The Settings defaults (`new_session.effort`, `new_session.permission_mode`) a harness switch falls back to. */
  defaults: { effort: unknown; permission: unknown };
}): PickerModel {
  const info = harnessInfo(harnesses, value.harness);
  const permission = value.permission ?? defaultPermission(info, defaults.permission);

  return {
    models: modelCatalog(harnesses),
    selected: { harness: value.harness, model: value.model },
    modelName: info?.models.find((model) => model.id === value.model)?.name ?? info?.name ?? "No harness",
    effortName: value.effort ? effortLabel(value.effort) : null,
    onPickModel: (choice) => {
      const next = harnessInfo(harnesses, choice.harness);
      if (!next) return;
      // A harness only offers its own levels and modes, so a switch keeps what the new one can run.
      // What it can't run falls back to the Settings default, as a new session's first harness does.
      const effort =
        value.effort && next.efforts.includes(value.effort) ? value.effort : defaultEffort(next, defaults.effort);
      onChange({
        harness: choice.harness,
        model: choice.id,
        effort,
        permission: next.permissions.includes(permission) ? permission : defaultPermission(next, defaults.permission),
      });
    },
    thinking:
      info && info.efforts.length > 0
        ? {
            id: "thinking",
            label: "Thinking",
            value: value.effort ?? "",
            choices: info.efforts.map((effort) => ({ value: effort, label: effortLabel(effort) })),
            onPick: (effort) => onChange({ effort: effort as Effort }),
          }
        : null,
    mode: null,
  };
}


