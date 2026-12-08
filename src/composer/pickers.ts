import { toast } from "sonner";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Permission } from "@/protocol/Permission";
import type { Project } from "@/protocol/Project";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";

import {
  availableHarnesses,
  choiceName,
  configOption,
  currentMode,
  defaultPermission,
  effortLabel,
  harnessInfo,
  modeChoices,
  modeName,
  permissionChoice,
  PERMISSION_CHOICES,
  type NewSessionDraft,
} from "./controls.logic";
import type { Picker, Toggle } from "./OptionsMenu";

/**
 * What the options menu offers: the settings of an open session, written to the host as they are picked, or the
 * draft of a session not started yet.
 */

/** A rejected pick leaves the setting where it was and says so; the host's message is the useful part. */
function report(what: string) {
  return (error: unknown) => {
    toast.error(what, { description: error instanceof Error ? error.message : String(error) });
  };
}

function permissionPicker(
  info: HarnessInfo | null,
  permission: Permission,
  onPick: (value: Permission) => void,
  disabled = false,
): Picker {
  return {
    id: "permission",
    label: "Permissions",
    value: permission,
    current: permissionChoice(permission).label,
    disabled,
    choices: PERMISSION_CHOICES.map((choice) => {
      const unavailable = info ? !info.permissions.includes(choice.value) : false;
      return {
        value: choice.value,
        label: choice.label,
        detail: unavailable ? "Unavailable for this harness" : choice.detail,
        disabled: unavailable,
      };
    }),
    onPick: (value) => onPick(value as Permission),
  };
}

export function threadPickers({
  threadId,
  summary,
  state,
  harnesses,
}: {
  threadId: string;
  summary: ThreadSummary | undefined;
  state: ThreadState | null;
  harnesses: HarnessInfo[];
}): Picker[] {
  const current = summary?.harness ?? null;
  const info = harnessInfo(harnesses, current);

  const modelOption = configOption(state, "model");
  const modelChoices: Array<[string, string]> =
    modelOption?.choices ?? info?.models.map((model) => [model.id, model.name] as [string, string]) ?? [];
  const modelValue = summary?.model ?? modelOption?.current ?? null;
  const modelName =
    choiceName(modelOption, modelValue) ?? modelChoices.find(([id]) => id === modelValue)?.[1] ?? "Default model";

  const pickers: Picker[] = [
    {
      id: "harness",
      label: "Harness",
      value: current ?? "",
      current: info?.name ?? "None",
      empty: "No harness can run right now.",
      choices: availableHarnesses(harnesses).map((entry) => ({ value: entry.harness, label: entry.name })),
      onPick: (value) => {
        if (value === current) return;
        api.setThreadHarness(threadId, value as Harness).catch(report("Could not switch harness"));
      },
    },
    {
      id: "model",
      label: "Model",
      value: modelValue ?? "",
      current: modelName,
      inSummary: true,
      empty: "This harness picks its own model.",
      choices: modelChoices.map(([id, name]) => ({ value: id, label: name })),
      onPick: (value) => {
        if (value === modelValue) return;
        const request = modelOption
          ? api.setThreadOption(threadId, "model", value)
          : current
            ? api.setThreadHarness(threadId, current, value)
            : Promise.reject(new Error("this session has no harness to change the model on"));
        request.catch(report("Could not change the model"));
      },
    },
  ];

  const thought = configOption(state, "thought_level");
  if (thought) {
    pickers.push({
      id: "thinking",
      label: "Thinking",
      value: thought.current,
      current: choiceName(thought, thought.current) ?? thought.name,
      inSummary: true,
      choices: thought.choices.map(([id, name]) => ({ value: id, label: name })),
      onPick: (value) =>
        api.setThreadOption(threadId, "thought_level", value).catch(report("Could not change the thinking level")),
    });
  }

  const modes = modeChoices(state);
  if (modes.length > 0) {
    pickers.push({
      id: "mode",
      label: "Mode",
      value: currentMode(state) ?? "",
      current: modeName(state) ?? "Default",
      choices: modes.map(([id, name]) => ({ value: id, label: name })),
      // ACP modes travel as a config option; the host routes the category to the session.
      onPick: (value) => api.setThreadOption(threadId, "mode", value).catch(report("Could not change the mode")),
    });
  }

  pickers.push(
    permissionPicker(info, summary?.permission ?? defaultPermission(info), (value) =>
      api.setThreadPermission(threadId, value).catch(report("Could not change the permission mode")),
    ),
  );
  return pickers;
}

export function newSessionPickers({
  value,
  onChange,
  projects,
  harnesses,
  disabled = false,
}: {
  value: NewSessionDraft;
  onChange: (patch: Partial<NewSessionDraft>) => void;
  projects: Project[];
  harnesses: HarnessInfo[];
  disabled?: boolean;
}): { pickers: Picker[]; toggles: Toggle[] } {
  const available = availableHarnesses(harnesses);
  const info = harnessInfo(harnesses, value.harness);
  const project = projects.find((entry) => entry.id === value.projectId) ?? null;
  const permission = value.permission ?? defaultPermission(info);

  const pickers: Picker[] = [
    {
      id: "project",
      label: "Project",
      value: value.projectId ?? "",
      current: project?.name ?? "None",
      inSummary: true,
      disabled,
      empty: "Add a project to start a session.",
      choices: projects.map((entry) => ({ value: entry.id, label: entry.name, detail: entry.path })),
      onPick: (projectId) => onChange({ projectId }),
    },
    {
      id: "harness",
      label: "Harness",
      value: value.harness ?? "",
      current: info?.name ?? "None",
      disabled,
      empty: "No harness can run right now.",
      choices: available.map((entry) => ({ value: entry.harness, label: entry.name })),
      onPick: (harness) => {
        const next = available.find((entry) => entry.harness === harness) ?? null;
        if (!next) return;
        // A harness only offers its own models and levels, so the pick resets to what the new one can run.
        const effort =
          value.effort && next.efforts.includes(value.effort) ? value.effort : (next.efforts[0] ?? null);
        onChange({
          harness: next.harness,
          model: next.models[0]?.id ?? null,
          effort,
          permission: next.permissions.includes(permission) ? permission : defaultPermission(next),
        });
      },
    },
  ];

  if (info && info.models.length > 0) {
    pickers.push({
      id: "model",
      label: "Model",
      value: value.model ?? "",
      current: info.models.find((model) => model.id === value.model)?.name ?? "Default model",
      inSummary: true,
      disabled,
      choices: info.models.map((model) => ({ value: model.id, label: model.name })),
      onPick: (model) => onChange({ model }),
    });
  }

  if (info && info.efforts.length > 0) {
    pickers.push({
      id: "thinking",
      label: "Thinking",
      value: value.effort ?? "",
      current: value.effort ? effortLabel(value.effort) : "Default",
      inSummary: value.effort !== null,
      disabled,
      choices: info.efforts.map((effort) => ({ value: effort, label: effortLabel(effort) })),
      onPick: (effort) => onChange({ effort: effort as Effort }),
    });
  }

  pickers.push(permissionPicker(info, permission, (next) => onChange({ permission: next }), disabled));

  const toggles: Toggle[] = [
    {
      id: "worktree",
      label: "Work in a worktree",
      checked: value.worktree,
      disabled: disabled || project === null,
      onChange: (worktree) => onChange({ worktree }),
    },
    {
      id: "side",
      label: "Side chat",
      checked: value.side,
      disabled,
      onChange: (side) => onChange({ side }),
    },
  ];
  return { pickers, toggles };
}
