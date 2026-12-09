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
  PERMISSION_CHOICES,
  type NewSessionDraft,
} from "./controls.logic";

/**
 * What the composer's model picker offers, as data: the models of every harness that can run, grouped by harness,
 * then the thinking level, the permission mode and the agent's mode as rows of choices. An open session writes each
 * pick to the host; a session not started yet keeps them in its draft.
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
  /** Why the choice cannot be picked, when it cannot. */
  refusal?: string;
}

export interface ChoiceRow {
  id: string;
  label: string;
  value: string;
  choices: Choice[];
  onPick: (value: string) => void;
}

export interface Toggle {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

export interface PickerModel {
  models: ModelChoice[];
  selected: { harness: Harness | null; model: string | null };
  /** The name on the button. */
  modelName: string;
  /** The short thinking level beside it, when the harness has one. */
  effortName: string | null;
  onPickModel: (choice: ModelChoice) => void;
  rows: ChoiceRow[];
  /** The project a new session starts in; an open session has its own. */
  project: ChoiceRow | null;
  toggles: Toggle[];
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

function permissionRow(info: HarnessInfo | null, permission: Permission, onPick: (value: Permission) => void): ChoiceRow {
  return {
    id: "permission",
    label: "Permissions",
    value: permission,
    choices: PERMISSION_CHOICES.map((choice) => ({
      value: choice.value,
      label: choice.label,
      refusal: info && !info.permissions.includes(choice.value) ? "Unavailable for this harness" : undefined,
    })),
    onPick: (value) => onPick(value as Permission),
  };
}

export function threadPicker({
  threadId,
  summary,
  state,
  harnesses,
}: {
  threadId: string;
  summary: ThreadSummary | undefined;
  state: ThreadState | null;
  harnesses: HarnessInfo[];
}): PickerModel {
  const current = summary?.harness ?? null;
  const info = harnessInfo(harnesses, current);
  const modelOption = configOption(state, "model");
  const ownModels: Array<[string, string]> =
    modelOption?.choices ?? info?.models.map((model) => [model.id, model.name] as [string, string]) ?? [];
  const modelValue = summary?.model ?? modelOption?.current ?? null;
  const modelName =
    choiceName(modelOption, modelValue) ?? ownModels.find(([id]) => id === modelValue)?.[1] ?? info?.name ?? "Model";

  const rows: ChoiceRow[] = [];
  const thought = configOption(state, "thought_level");
  if (thought) {
    rows.push({
      id: "thinking",
      label: "Thinking",
      value: thought.current,
      choices: thought.choices.map(([value, label]) => ({ value, label })),
      onPick: (value) =>
        api.setThreadOption(threadId, "thought_level", value).catch(report("Could not change the thinking level")),
    });
  }
  rows.push(
    permissionRow(info, summary?.permission ?? defaultPermission(info), (value) =>
      api.setThreadPermission(threadId, value).catch(report("Could not change the permission mode")),
    ),
  );
  const modes = modeChoices(state);
  if (modes.length > 0) {
    rows.push({
      id: "mode",
      label: "Mode",
      value: currentMode(state) ?? "",
      choices: modes.map(([value, label]) => ({ value, label })),
      // ACP modes travel as a config option; the host routes the category to the session.
      onPick: (value) => api.setThreadOption(threadId, "mode", value).catch(report("Could not change the mode")),
    });
  }

  return {
    models: catalog(harnesses, current ? { harness: current, models: ownModels } : undefined),
    selected: { harness: current, model: modelValue },
    modelName,
    effortName: thought ? choiceName(thought, thought.current) : null,
    onPickModel: (choice) => {
      if (choice.harness === current && choice.id === modelValue) return;
      // The session's own option when it has one; a harness switch otherwise, which carries the model along.
      const request =
        choice.harness === current && modelOption
          ? api.setThreadOption(threadId, "model", choice.id)
          : api.setThreadHarness(threadId, choice.harness, choice.id);
      request.catch(report("Could not change the model"));
    },
    rows,
    project: null,
    toggles: [],
  };
}

export function newSessionPicker({
  value,
  onChange,
  projects,
  harnesses,
}: {
  value: NewSessionDraft;
  onChange: (patch: Partial<NewSessionDraft>) => void;
  projects: Project[];
  harnesses: HarnessInfo[];
}): PickerModel {
  const info = harnessInfo(harnesses, value.harness);
  const permission = value.permission ?? defaultPermission(info);
  const project = projects.find((entry) => entry.id === value.projectId) ?? null;

  const rows: ChoiceRow[] = [];
  if (info && info.efforts.length > 0) {
    rows.push({
      id: "thinking",
      label: "Thinking",
      value: value.effort ?? "",
      choices: info.efforts.map((effort) => ({ value: effort, label: effortLabel(effort) })),
      onPick: (effort) => onChange({ effort: effort as Effort }),
    });
  }
  rows.push(permissionRow(info, permission, (next) => onChange({ permission: next })));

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
    rows,
    project: {
      id: "project",
      label: "Project",
      value: value.projectId ?? "",
      choices: projects.map((entry) => ({ value: entry.id, label: entry.name })),
      onPick: (projectId) => onChange({ projectId }),
    },
    toggles: [
      {
        id: "worktree",
        label: "Worktree",
        checked: value.worktree,
        disabled: project === null,
        onChange: (worktree) => onChange({ worktree }),
      },
      { id: "side", label: "Side chat", checked: value.side, onChange: (side) => onChange({ side }) },
    ],
  };
}

