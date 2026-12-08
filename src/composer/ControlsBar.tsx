import { Brain, Gauge, Shield, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";

import type { Harness } from "@/protocol/Harness";
import type { Permission } from "@/protocol/Permission";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";

import { ControlChip, ControlMenuLabel } from "./ControlChip";
import {
  availableHarnesses,
  choiceName,
  configOption,
  contextGauge,
  currentMode,
  defaultPermission,
  harnessAccent,
  harnessInfo,
  modeChoices,
  modeName,
  permissionChoice,
  PERMISSION_CHOICES,
} from "./controls.logic";
import { cn } from "@/lib/utils";

/** A rejected pick leaves the control where it was and says so; the host's message is the useful part. */
function report(what: string) {
  return (error: unknown) => {
    toast.error(what, { description: error instanceof Error ? error.message : String(error) });
  };
}

/**
 * The controls under the box while a session is open: harness and model in one picker, the thinking level, the
 * agent's mode, the permission mode, and how much of the context window the conversation has used.
 */
export function ComposerControlsBar({
  threadId,
  summary,
  state,
}: {
  threadId: string;
  summary: ThreadSummary | undefined;
  state: ThreadState | null;
}) {
  const harnesses = useAppStore((store) => store.harnesses);
  const available = availableHarnesses(harnesses);
  const current = summary?.harness ?? null;
  const info = harnessInfo(harnesses, current);

  const modelOption = configOption(state, "model");
  const modelChoices: Array<[string, string]> =
    modelOption?.choices ?? info?.models.map((model) => [model.id, model.name] as [string, string]) ?? [];
  const modelValue = summary?.model ?? modelOption?.current ?? null;
  const modelName =
    choiceName(modelOption, modelValue) ??
    modelChoices.find(([id]) => id === modelValue)?.[1] ??
    "Default model";

  const thoughtOption = configOption(state, "thought_level");
  const thoughtName = choiceName(thoughtOption, thoughtOption?.current ?? null);

  const modes = modeChoices(state);
  const mode = currentMode(state);

  const permission = summary?.permission ?? defaultPermission(info);
  const gauge = contextGauge(summary?.context ?? null);

  const pickModel = (value: string) => {
    if (value === modelValue) return;
    const request = modelOption
      ? api.setThreadOption(threadId, "model", value)
      : current
        ? api.setThreadHarness(threadId, current, value)
        : Promise.reject(new Error("this session has no harness to change the model on"));
    request.catch(report("Could not change the model"));
  };

  const pickHarness = (value: string) => {
    if (value === current) return;
    api.setThreadHarness(threadId, value as Harness).catch(report("Could not switch harness"));
  };

  const pickThought = (value: string) => {
    api.setThreadOption(threadId, "thought_level", value).catch(report("Could not change the thinking level"));
  };

  const pickMode = (value: string) => {
    // ACP modes travel as a config option; the host routes the category to the session.
    api.setThreadOption(threadId, "mode", value).catch(report("Could not change the mode"));
  };

  const pickPermission = (value: string) => {
    api.setThreadPermission(threadId, value as Permission).catch(report("Could not change the permission mode"));
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ControlChip
            chevron
            aria-label={`Harness and model: ${modelName}`}
            title={`${info?.name ?? "Harness"} · ${modelName}`}
          >
            <span
              className={cn("size-1.5 rounded-full", current ? harnessAccent(current) : "bg-muted-foreground")}
              aria-hidden="true"
            />
            <span className="truncate">{modelName}</span>
          </ControlChip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-96 w-64 overflow-y-auto">
          <ControlMenuLabel>Harness</ControlMenuLabel>
          <DropdownMenuRadioGroup value={current ?? ""} onValueChange={pickHarness}>
            {available.map((entry) => (
              <DropdownMenuRadioItem key={entry.harness} value={entry.harness} className="text-xs">
                <span className={cn("size-1.5 rounded-full", harnessAccent(entry.harness))} aria-hidden="true" />
                {entry.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {available.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">No harness can run right now.</div>
          ) : null}
          <DropdownMenuSeparator />
          <ControlMenuLabel>Model</ControlMenuLabel>
          <DropdownMenuRadioGroup value={modelValue ?? ""} onValueChange={pickModel}>
            {modelChoices.map(([id, name]) => (
              <DropdownMenuRadioItem key={id} value={id} className="text-xs">
                <span className="truncate">{name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {modelChoices.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">
              This harness picks its own model.
            </div>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      {thoughtOption ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ControlChip chevron aria-label={`Thinking level: ${thoughtName ?? thoughtOption.name}`}>
              <Brain aria-hidden="true" />
              <span className="truncate">{thoughtName ?? thoughtOption.name}</span>
            </ControlChip>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Thinking</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={thoughtOption.current} onValueChange={pickThought}>
              {thoughtOption.choices.map(([id, name]) => (
                <DropdownMenuRadioItem key={id} value={id} className="text-xs">
                  {name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {modes.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ControlChip chevron aria-label={`Agent mode: ${modeName(state) ?? mode ?? "default"}`}>
              <SlidersHorizontal aria-hidden="true" />
              <span className="truncate">{modeName(state) ?? "Mode"}</span>
            </ControlChip>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-52">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Mode</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={mode ?? ""} onValueChange={pickMode}>
              {modes.map(([id, name]) => (
                <DropdownMenuRadioItem key={id} value={id} className="text-xs">
                  {name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ControlChip chevron aria-label={`Permissions: ${permissionChoice(permission).label}`}>
            <Shield aria-hidden="true" />
            <span className="truncate">{permissionChoice(permission).label}</span>
          </ControlChip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuLabel className="text-xs text-muted-foreground">Permissions</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={permission} onValueChange={pickPermission}>
            {PERMISSION_CHOICES.map((choice) => {
              const unavailable = info ? !info.permissions.includes(choice.value) : false;
              return (
                <DropdownMenuRadioItem
                  key={choice.value}
                  value={choice.value}
                  disabled={unavailable}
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

      {gauge ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              tabIndex={0}
              aria-label={`Context used: ${gauge.label}`}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs tabular-nums",
                gauge.tone === "critical"
                  ? "text-destructive"
                  : gauge.tone === "warning"
                    ? "text-warning"
                    : "text-subtle-foreground",
              )}
            >
              <Gauge aria-hidden="true" className="size-3.5" />
              {gauge.label}
            </span>
          </TooltipTrigger>
          <TooltipContent side="top">
            {gauge.percent}% of the context window used. The session compacts when it fills.
          </TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );
}
