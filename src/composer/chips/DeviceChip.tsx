import { Check, ChevronDown, Plus, WifiOff } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { DeviceIcon } from "@/components/DeviceIcon";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { continueOnDevice, hasDestinationCheckpoint, SESSION_REPLICATION_CAPABILITY, useCheckpoint } from "@/runtime/relay";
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
import { Spinner } from "@/ui/spinner";

import { ComposerChip } from "@/components/ComposerChip";

export function DeviceChip({
  environments,
  value,
  locked,
  remoteName,
  disabled,
  onPick,
  threadId,
  working,
  compact = false,
}: {
  environments: readonly EnvironmentState[];
  value: string | null;
  locked: boolean;
  /** The owning device's name when it is not among `environments`: a desktop this client is not connected to. */
  remoteName?: string | null;
  disabled?: boolean;
  onPick?: (hostId: string) => void;
  /** The open session, for continuing it on another device; null before a session starts. */
  threadId?: string | null;
  /** Whether the session is mid-turn, which blocks continuing it elsewhere. */
  working?: boolean;
  /** In the box's own toolbar on a phone, where the top bar already names the device. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [continuing, setContinuing] = useState<string | null>(null);
  const owner = environments.find((env) => env.id === value);
  const checkpoint = useCheckpoint(locked ? (threadId ?? null) : null);

  // A picked host that is not among the connected environments stays the target (sticky); show it as unavailable
  // rather than substituting a connected device, which would misrepresent where the session would start.
  const missing = !locked && value !== null && owner === undefined;
  const chosen = missing ? null : (owner ?? (locked ? null : (environments[0] ?? null)));
  const name = chosen?.name ?? (locked ? remoteName : null);
  if (!name && !missing) return null;
  const offline = locked && owner?.status !== "open";

  const pick = async (id: string) => {
    setOpen(false);
    if (!locked) return onPick?.(id);
    if (!threadId || id === value || continuing) return;
    setContinuing(id);
    try {
      await continueOnDevice(threadId, id);
    } catch (cause) {
      toast.error("Could not continue on that device", { description: messageOf(cause) });
    } finally {
      setContinuing(null);
    }
  };

  const reason = (env: EnvironmentState) => {
    if (env.status !== "open") return env.id === value ? "Current device · offline" : "Offline";
    if (!locked || env.id === value) return null;
    if (working && !offline) return "Session is working";
    if (offline && checkpoint === null && !(threadId && hasDestinationCheckpoint(env.id, threadId))) return "No checkpoint cached";
    if ((env.welcome && !env.welcome.host.capabilities.includes(SESSION_REPLICATION_CAPABILITY)) ||
      (!offline && owner?.welcome && !owner.welcome.host.capabilities.includes(SESSION_REPLICATION_CAPABILITY))) return "Update m4code";
    if (env.welcome && !env.peers.some((peer) => peer.hostId === value && peer.linked)) return "Link these desktops first";
    return null;
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={disabled || continuing !== null}>
        {missing ? (
          <ComposerChip tone="strip" aria-label="Device unavailable" title="The picked device is not connected">
            <WifiOff aria-hidden className="size-[13px] shrink-0" />
            <span className="max-w-36 truncate">Device unavailable</span>
            <ChevronDown aria-hidden className="size-[11px] opacity-70" />
          </ComposerChip>
        ) : (
          <ComposerChip tone="strip" aria-label={`Device: ${name!}`} title={locked ? "Continue on another device" : `Run session on ${name!}`}>
            {continuing ? <Spinner className="size-[13px] shrink-0" /> :
              <DeviceIcon name={name!} isLocal={chosen?.isLocal ?? false} className="size-[13px] shrink-0" />}
            {compact ? null : (
              <>
                <span className="max-w-36 truncate">{name!}</span>
                <ChevronDown aria-hidden className="size-[11px] opacity-70" />
              </>
            )}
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
            <CommandGroup heading={locked ? "Continue on device" : "Run on device"}>
              {locked && !owner && name && (
                <CommandItem disabled value={value ?? "offline"}>
                  <DeviceIcon name={name} isLocal={false} className="size-[15px]" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{name}</span>
                    <span className="text-xs text-subtle-foreground">Current device · offline</span>
                  </div>
                  <Check aria-hidden className="size-[15px]" />
                </CommandItem>
              )}
              {environments.map((env) => {
                const unavailable = reason(env);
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
                    disabled={unavailable !== null || (locked && env.id === value)}
                    onSelect={() => void pick(env.id)}
                  >
                    <DeviceIcon name={env.name} isLocal={env.isLocal} className="size-[15px] shrink-0 text-muted-foreground" />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate">{env.name}</span>
                        <span className={cn("size-1.5 shrink-0 rounded-full", statusTone)} aria-hidden />
                      </div>
                      <span className="truncate font-mono text-[12px] text-subtle-foreground">
                        {unavailable ?? (env.isLocal ? "This computer" : (env.address ?? "Remote"))}
                      </span>
                    </div>
                    {env.id === chosen?.id ? <Check aria-hidden className="size-[15px] shrink-0" /> : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
            {offline && checkpoint !== null && (
              <div className="px-3 py-2 text-xs text-subtle-foreground">
                Checkpoint from {new Date(checkpoint).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
              </div>
            )}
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
