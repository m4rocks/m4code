import { Check, ChevronDown, Plus, WifiOff } from "lucide-react";
import { useState } from "react";

import { DeviceIcon } from "@/components/DeviceIcon";
import { cn } from "@/lib/utils";
import type { EnvironmentState } from "@/runtime/store";
import { runCommand } from "@/shell/commands/registry";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

import { ComposerChip } from "@/components/ComposerChip";

/**
 * Session-level device selector (matching T3 Code's `BranchToolbarEnvironmentSelector`):
 * - Before a session starts (`locked = false`), opens a dropdown of every connected device so you can choose which
 *   machine the new session runs on.
 * - Once a session exists (`locked = true`), shows a non-interactive badge naming the owning device when multiple
 *   devices are connected.
 */
export function DeviceChip({
  environments,
  value,
  locked,
  remoteName,
  disabled,
  onPick,
}: {
  environments: readonly EnvironmentState[];
  value: string | null;
  locked: boolean;
  /** The owning device's name when it is not among `environments`: a desktop this client is not connected to. */
  remoteName?: string | null;
  disabled?: boolean;
  onPick?: (hostId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const owner = environments.find((env) => env.id === value);

  if (locked) {
    const name = owner?.name ?? remoteName;
    if (!name) return null;
    return (
      <span
        aria-label={`Running on ${name}`}
        title={`Running on ${name}`}
        className="inline-flex h-6 max-w-44 items-center gap-1 rounded-md px-1.5 text-[12.5px] text-subtle-foreground"
      >
        <DeviceIcon name={name} isLocal={owner?.isLocal ?? false} className="size-[13px] shrink-0" />
        <span className="truncate">{name}</span>
      </span>
    );
  }

  // A picked host that is not among the connected environments stays the target (sticky); show it as unavailable
  // rather than substituting a connected device, which would misrepresent where the session would start.
  const missing = value !== null && owner === undefined;
  const chosen = missing ? null : (owner ?? environments[0] ?? null);
  if (chosen === null && !missing) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={disabled}>
        {missing ? (
          <ComposerChip tone="strip" aria-label="Device unavailable" title="The picked device is not connected">
            <WifiOff aria-hidden className="size-[13px] shrink-0" />
            <span className="max-w-36 truncate">Device unavailable</span>
            <ChevronDown aria-hidden className="size-[11px] opacity-70" />
          </ComposerChip>
        ) : (
          <ComposerChip tone="strip" aria-label={`Device: ${chosen!.name}`} title={`Run session on ${chosen!.name}`}>
            <DeviceIcon name={chosen!.name} isLocal={chosen!.isLocal} className="size-[13px] shrink-0" />
            <span className="max-w-36 truncate">{chosen!.name}</span>
            <ChevronDown aria-hidden className="size-[11px] opacity-70" />
          </ComposerChip>
        )}
      </PopoverTrigger>
      <PopoverContent align="start" side="top" collisionPadding={8} className="w-[280px] p-0">
        <Command defaultValue={chosen?.id ?? ""}>
          {environments.length > 4 ? <CommandInput placeholder="Search devices" aria-label="Search devices" /> : null}
          <CommandList className="max-h-[260px]">
            <CommandEmpty className="py-3 text-center text-xs text-subtle-foreground">
              No devices connected.
            </CommandEmpty>
            <CommandGroup heading="Run on device">
              {environments.map((env) => {
                const statusTone =
                  env.status === "open"
                    ? "bg-state-open"
                    : env.status === "connecting" || env.status === "reconnecting"
                      ? "bg-warning"
                      : "bg-destructive";
                return (
                  <CommandItem
                    key={env.id}
                    value={env.id}
                    keywords={[env.name, env.address ?? ""]}
                    disabled={env.status !== "open"}
                    onSelect={() => {
                      onPick?.(env.id);
                      setOpen(false);
                    }}
                  >
                    <DeviceIcon name={env.name} isLocal={env.isLocal} className="size-[15px] shrink-0 text-muted-foreground" />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate">{env.name}</span>
                        <span className={cn("size-1.5 shrink-0 rounded-full", statusTone)} aria-hidden />
                      </div>
                      <span className="truncate font-mono text-[11.5px] text-subtle-foreground">
                        {env.isLocal ? "This computer" : (env.address ?? "Remote")}
                      </span>
                    </div>
                    {env.id === chosen?.id ? <Check aria-hidden className="size-[15px] shrink-0" /> : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
            <CommandSeparator />
            <CommandGroup>
              <CommandItem
                value="action:connect-device"
                onSelect={() => {
                  setOpen(false);
                  runCommand("settings.devices");
                }}
              >
                <Plus aria-hidden className="size-[15px] text-muted-foreground" />
                <span>Connect another device…</span>
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
