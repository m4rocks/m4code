import { toast } from "sonner";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";
import { patchThreadOptimistic, patchThreadStateOptimistic } from "@/runtime/store";

import type { StagedHandoff } from "../composerDraft";
import {
  availableHarnesses,
  choiceName,
  configOption,
  currentMode,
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

export interface ModelChoice {
  harness: Harness;
  harnessName: string;
  id: string;
  name: string;
}

export interface Choice {
  value: string;
  label: string;
}

export interface ChoiceRow {
  id: string;
  label: string;
  value: string;
  choices: Choice[];
  onPick: (value: string) => void;
}

export interface PickerModel {
  models: ModelChoice[];
  selected: { harness: Harness | null; model: string | null };
  /** The name on the button. */
  modelName: string;
  /** The short thinking level beside it, when the harness has one. */
  effortName: string | null;
  onPickModel: (choice: ModelChoice) => void;
  /** The thinking levels, lowest first, as the slider's steps; null when the harness has none. */
  thinking: ChoiceRow | null;
  /** The agent's own modes (plan, ask, …), when it has any. */
  mode: ChoiceRow | null;
}

/** A rejected pick leaves the setting where it was and says so; the host's message is the useful part. */
function report(what: string) {
  return (error: unknown) => {
    toast.error(what, { description: error instanceof Error ? error.message : String(error) });
  };
}

/** Every model of every harness that can run, the harness's own order kept. */
function catalog(harnesses: HarnessInfo[], own?: { harness: Harness; models: Array<[string, string]> }): ModelChoice[] {
  return availableHarnesses(harnesses).flatMap((info) => {
    const models =
      own && own.harness === info.harness ? own.models : info.models.map((model) => [model.id, model.name] as [string, string]);
    return models.map(([id, name]) => ({ harness: info.harness, harnessName: info.name, id, name }));
  });
}

/** The model value an agent uses for "whatever the account defaults to". */
const AGENT_DEFAULT = "default";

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
  // m4code asked for lands. The harness catalog leaves it out, and so does this picker.
  const ownModels: Array<[string, string]> = (
    modelOption?.choices ?? currentInfo?.models.map((model) => [model.id, model.name] as [string, string]) ?? []
  ).filter(([id]) => id !== AGENT_DEFAULT);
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
    models: catalog(harnesses, current ? { harness: current, models: ownModels } : undefined),
    selected: { harness: displayHarness, model: modelValue },
    modelName,
    effortName,
    onPickModel: (choice) => {
      // Picking a model on another harness stages the handoff until the next message is sent, leaving the current
      // session untouched if the user changes their mind or is still reading/typing.
      if (choice.harness !== current && onStageHandoff) {
        if (activeStaged && activeStaged.harness === choice.harness && activeStaged.model === choice.id) return;
        onStageHandoff({
          harness: choice.harness,
          model: choice.id,
          effort: activeStaged && activeStaged.harness === choice.harness ? activeStaged.effort : null,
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
}: {
  value: NewSessionDraft;
  onChange: (patch: Partial<NewSessionDraft>) => void;
  harnesses: HarnessInfo[];
}): PickerModel {
  const info = harnessInfo(harnesses, value.harness);
  const permission = value.permission ?? defaultPermission(info);

  return {
    models: catalog(harnesses),
    selected: { harness: value.harness, model: value.model },
    modelName: info?.models.find((model) => model.id === value.model)?.name ?? info?.name ?? "No harness",
    effortName: value.effort ? effortLabel(value.effort) : null,
    onPickModel: (choice) => {
      const next = harnessInfo(harnesses, choice.harness);
      if (!next) return;
      // A harness only offers its own levels and modes, so a switch keeps what the new one can run.
      const effort = value.effort && next.efforts.includes(value.effort) ? value.effort : (next.efforts[0] ?? null);
      onChange({
        harness: choice.harness,
        model: choice.id,
        effort,
        permission: next.permissions.includes(permission) ? permission : defaultPermission(next),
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

/** The choice `delta` steps from the current one, held at the ends; null when there is nowhere to go. */
export function stepChoice(row: ChoiceRow, delta: number): string | null {
  const at = row.choices.findIndex((choice) => choice.value === row.value);
  const next = Math.min(row.choices.length - 1, Math.max(0, (at === -1 ? 0 : at) + delta));
  const choice = row.choices[next];
  return choice === undefined || choice.value === row.value ? null : choice.value;
}
