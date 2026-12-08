import { Brain, FolderOpen, GitBranch, MessagesSquare, Shield } from "lucide-react";

import type { Effort } from "@/protocol/Effort";
import type { Permission } from "@/protocol/Permission";
import { useAppStore } from "@/runtime/store";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { cn } from "@/lib/utils";

import { ControlChip, ControlMenuLabel } from "./ControlChip";
import {
  availableHarnesses,
  defaultPermission,
  effortLabel,
  harnessAccent,
  harnessInfo,
  permissionChoice,
  PERMISSION_CHOICES,
  type NewSessionDraft,
} from "./controls.logic";

/**
 * What a session needs before it exists: the project it runs in, the harness and model, how much it may do
 * without asking, and whether it gets its own worktree or sits beside the inbox as a side chat.
 */
export function NewSessionControls({
  value,
  onChange,
  disabled = false,
}: {
  value: NewSessionDraft;
  onChange: (patch: Partial<NewSessionDraft>) => void;
  disabled?: boolean;
}) {
  const projects = useAppStore((store) => store.projects);
  const harnesses = useAppStore((store) => store.harnesses);
  const available = availableHarnesses(harnesses);
  const info = harnessInfo(harnesses, value.harness);
  const project = projects.find((entry) => entry.id === value.projectId) ?? null;
  const permission = value.permission ?? defaultPermission(info);

  const pickHarness = (harness: string) => {
    const next = available.find((entry) => entry.harness === harness) ?? null;
    if (!next) return;
    // A harness only offers its own models and levels, so the pick resets to what the new one can run.
    const effort = value.effort && next.efforts.includes(value.effort) ? value.effort : (next.efforts[0] ?? null);
    onChange({
      harness: next.harness,
      model: next.models[0]?.id ?? null,
      effort,
      permission: next.permissions.includes(permission) ? permission : defaultPermission(next),
    });
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ControlChip
            chevron
            disabled={disabled || projects.length === 0}
            aria-label={`Project: ${project?.name ?? "none"}`}
            title={project?.path ?? "Add a project to start a session"}
          >
            <FolderOpen aria-hidden="true" />
            <span className="truncate">{project?.name ?? "No project"}</span>
          </ControlChip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto">
          <ControlMenuLabel>Project</ControlMenuLabel>
          <DropdownMenuRadioGroup
            value={value.projectId ?? ""}
            onValueChange={(projectId) => onChange({ projectId })}
          >
            {projects.map((entry) => (
              <DropdownMenuRadioItem key={entry.id} value={entry.id} className="text-xs">
                <span className="truncate">{entry.name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ControlChip
            chevron
            disabled={disabled || available.length === 0}
            aria-label={`Harness: ${info?.name ?? "none"}`}
          >
            <span
              className={cn("size-1.5 rounded-full", value.harness ? harnessAccent(value.harness) : "bg-muted-foreground")}
              aria-hidden="true"
            />
            <span className="truncate">{info?.name ?? "No harness"}</span>
          </ControlChip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          <ControlMenuLabel>Harness</ControlMenuLabel>
          <DropdownMenuRadioGroup value={value.harness ?? ""} onValueChange={pickHarness}>
            {available.map((entry) => (
              <DropdownMenuRadioItem key={entry.harness} value={entry.harness} className="text-xs">
                <span className={cn("size-1.5 rounded-full", harnessAccent(entry.harness))} aria-hidden="true" />
                {entry.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      {info && info.models.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ControlChip
              chevron
              disabled={disabled}
              aria-label={`Model: ${info.models.find((model) => model.id === value.model)?.name ?? "default"}`}
            >
              <span className="truncate">
                {info.models.find((model) => model.id === value.model)?.name ?? "Default model"}
              </span>
            </ControlChip>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 w-60 overflow-y-auto">
            <ControlMenuLabel>Model</ControlMenuLabel>
            <DropdownMenuRadioGroup
              value={value.model ?? ""}
              onValueChange={(model) => onChange({ model })}
            >
              {info.models.map((model) => (
                <DropdownMenuRadioItem key={model.id} value={model.id} className="text-xs">
                  <span className="truncate">{model.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {info && info.efforts.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ControlChip
              chevron
              disabled={disabled}
              aria-label={`Thinking level: ${value.effort ? effortLabel(value.effort) : "default"}`}
            >
              <Brain aria-hidden="true" />
              <span className="truncate">{value.effort ? effortLabel(value.effort) : "Thinking"}</span>
            </ControlChip>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-44">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Thinking</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={value.effort ?? ""}
              onValueChange={(effort) => onChange({ effort: effort as Effort })}
            >
              {info.efforts.map((effort) => (
                <DropdownMenuRadioItem key={effort} value={effort} className="text-xs">
                  {effortLabel(effort)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ControlChip chevron disabled={disabled} aria-label={`Permissions: ${permissionChoice(permission).label}`}>
            <Shield aria-hidden="true" />
            <span className="truncate">{permissionChoice(permission).label}</span>
          </ControlChip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuLabel className="text-xs text-muted-foreground">Permissions</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={permission}
            onValueChange={(next) => onChange({ permission: next as Permission })}
          >
            {PERMISSION_CHOICES.map((choice) => {
              const unavailable = info ? !info.permissions.includes(choice.value) : false;
              return (
                <DropdownMenuRadioItem
                  key={choice.value}
                  value={choice.value}
                  disabled={unavailable || disabled}
                  className="items-start py-1.5"
                >
                  <span className="flex flex-col gap-0.5">
                    <span className="text-xs">{choice.label}</span>
                    <span className="text-xs text-muted-foreground">
                      {unavailable ? "Unavailable for this harness" : choice.detail}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <ControlChip
        aria-pressed={value.worktree}
        disabled={disabled || project === null}
        onClick={() => onChange({ worktree: !value.worktree })}
        title="Run the session in its own git worktree"
        aria-label="Work in a worktree"
      >
        <GitBranch aria-hidden="true" />
        <span>Worktree</span>
      </ControlChip>

      <ControlChip
        aria-pressed={value.side}
        disabled={disabled}
        onClick={() => onChange({ side: !value.side })}
        title="Keep the session out of the inbox"
        aria-label="Start as a side chat"
      >
        <MessagesSquare aria-hidden="true" />
        <span>Side</span>
      </ControlChip>
    </div>
  );
}
